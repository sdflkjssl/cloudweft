#!/usr/bin/env python3
"""CloudWeft native Linux provider supervisor; the shared Bridge owns cloud I/O."""
from __future__ import annotations
import argparse
import json
import logging
import os
import signal
import subprocess
import sys
import tempfile
import time
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from urllib.request import Request, urlopen

from bridge_client import Bridge

LOG = logging.getLogger("cloudweft")
HOME = Path.home()
DATA = Path(os.environ.get("CLOUDWEFT_DATA_DIR", HOME / ".local/share/cloudweft")).expanduser()
CONFIG = Path(os.environ.get("CLOUDWEFT_CONFIG_DIR", HOME / ".config/cloudweft")).expanduser()
CACHE = Path(os.environ.get("CLOUDWEFT_CACHE_DIR", HOME / ".cache/cloudweft")).expanduser()
MOUNT_ROOT = Path(os.environ.get("CLOUDWEFT_MOUNT_ROOT", HOME / "CloudWeft")).expanduser()
ALIST = os.environ.get("CLOUDWEFT_ALIST_URL", "http://127.0.0.1:5244").rstrip("/")
REFRESH = int(os.environ.get("CLOUDWEFT_REFRESH_SECONDS", "30"))
STOP = False

def http(method, uri, *, headers=None, payload=None, timeout=12):
    with urlopen(Request(uri, data=payload, method=method, headers=headers or {}), timeout=timeout) as response:
        return response.read()

def alist_password():
    return os.environ.get("CLOUDWEFT_ALIST_PASSWORD") or (DATA / "alist-admin-pass.txt").read_text().strip()

# Administrative import only; all filesystem traffic and live discovery use Bridge.
def alist_api():
    payload = json.loads(http("POST", ALIST + "/api/auth/login",
                              headers={"Content-Type":"application/json"},
                              payload=json.dumps({"username":"admin","password":alist_password()}).encode()))
    if payload.get("code") != 200:
        raise RuntimeError("AList login rejected")
    listed = json.loads(http("GET", ALIST + "/api/admin/storage/list",
                             headers={"Authorization":payload["data"]["token"]}))
    if listed.get("code") != 200:
        raise RuntimeError("AList storage list rejected")
    return listed.get("data", {}).get("content") or []

@dataclass(frozen=True)
class Storage:
    sid: str
    display: str
    mount: str
    status: str
    driver: str = ""

    @staticmethod
    def from_bridge(item):
        sid = str(item["id"])
        if not sid.startswith("s") or not sid[1:].isdigit():
            raise ValueError("Invalid storage ID")
        mount = item["mountPath"]
        display = str(item.get("displayName") or mount.rstrip("/").split("/")[-1] or sid)
        display = unicodedata.normalize("NFC", display).replace("/", "_").replace("\\", "_")
        display = "".join(c if c.isprintable() else "_" for c in display).strip(" .") or sid
        return Storage(sid, display, mount, str(item.get("status") or ""), str(item.get("driver") or ""))

    @staticmethod
    def from_alist(item):
        return Storage.from_bridge({"id":"s"+str(int(item["id"])), "mountPath":item["mount_path"],
                                   "displayName":item.get("remark"), "status":item.get("status"),
                                   "driver":item.get("driver")})

def mountpoints():
    return {line.split()[4].replace("\\040"," ") for line in Path("/proc/self/mountinfo").read_text().splitlines()}

def save_atomic(path, content, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd,tmp = tempfile.mkstemp(dir=path.parent,prefix=".cloudweft-")
    try:
        os.fchmod(fd,mode)
        with os.fdopen(fd,"w",encoding="utf-8") as file:
            file.write(content)
            file.flush()
            os.fsync(file.fileno())
        os.replace(tmp,path)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)

def load_roots():
    path = CONFIG / "roots.json"
    return json.loads(path.read_text()) if path.exists() else {}

def choose_root(store, roots):
    if store.sid in roots:
        path=Path(roots[store.sid])
        if path.resolve().parent != MOUNT_ROOT.resolve():
            raise RuntimeError("Registered mount escapes CloudWeft root")
        return path
    candidate=MOUNT_ROOT / store.display
    reserved=set(roots.values())
    if str(candidate) in reserved or candidate.exists():
        candidate=MOUNT_ROOT / (store.display+" ("+store.sid+")")
    if str(candidate) in reserved or candidate.exists():
        raise RuntimeError("Both mount names occupied: "+store.sid)
    roots[store.sid]=str(candidate)
    save_atomic(CONFIG/"roots.json",json.dumps(roots,ensure_ascii=False,indent=2))
    return candidate

def terminate_mount(proc, root):
    if str(root) in mountpoints():
        if subprocess.run(["fusermount3","-u",str(root)],check=False).returncode:
            LOG.warning("Mount busy; retaining worker: %s",root)
            return False
    if proc.poll() is None:
        try: proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try: proc.wait(timeout=8)
            except subprocess.TimeoutExpired: return False
    return True

class Supervisor:
    def __init__(self):
        self.children={}
        self.roots=load_roots()

    def start(self, store):
        root=choose_root(store,self.roots)
        if str(root) in mountpoints():
            LOG.warning("Mount already exists: %s",root)
            return
        root.mkdir(parents=True,exist_ok=True)
        if any(root.iterdir()):
            LOG.error("Refusing to hide local files in %s",root)
            return
        log_path=DATA/"logs"/(store.sid+".log")
        log_path.parent.mkdir(parents=True,exist_ok=True)
        log=log_path.open("a",encoding="utf-8")
        args=[sys.executable,str(Path(__file__).with_name("native_mount.py")),store.sid,str(root),
              str(CACHE/"native"/store.sid),"--password-file",str(DATA/"alist-admin-pass.txt")]
        try: proc=subprocess.Popen(args,stdout=log,stderr=log)
        except Exception: log.close(); raise
        self.children[store.sid]=(proc,root,log)

    def reconcile(self):
        try:
            records=Bridge("s1",alist_password()).storages()
        except Exception:
            # Existing metadata permits a cold start without network/Bridge.
            for sid,root in self.roots.items():
                if sid not in self.children and (CACHE/"native"/sid/"metadata.sqlite").exists():
                    self.start(Storage(sid,Path(root).name,"","offline"))
            raise
        configured={r["id"] for r in records if not r.get("disabled")}
        for sid,(proc,root,log) in list(self.children.items()):
            if sid not in configured or proc.poll() is not None:
                if terminate_mount(proc,root):
                    log.close(); del self.children[sid]
        for record in records:
            store=Storage.from_bridge(record)
            if store.sid not in self.children and not record.get("disabled"):
                self.start(store)

    def close(self):
        for sid,(proc,root,log) in list(self.children.items()):
            if terminate_mount(proc,root):
                log.close(); del self.children[sid]

def stop_signal(_sig,_frame):
    global STOP
    STOP=True

def run():
    for directory in (MOUNT_ROOT,DATA,CACHE): directory.mkdir(parents=True,exist_ok=True)
    signal.signal(signal.SIGTERM,stop_signal)
    signal.signal(signal.SIGINT,stop_signal)
    manager=Supervisor()
    try:
        while not STOP:
            try: manager.reconcile()
            except Exception as exc: LOG.warning("Bridge unavailable (retrying): %s",exc)
            for _ in range(max(1,REFRESH)):
                if STOP: break
                time.sleep(1)
    finally: manager.close()

def status():
    mounted=mountpoints()
    for sid,target in sorted(load_roots().items()):
        print(sid+"\t"+("mounted" if target in mounted else "unmounted")+"\t"+target)
    try:
        for record in Bridge("s1",alist_password()).storages():
            print("Bridge\t"+record["id"]+"\t"+record["displayName"]+"\t"+record["status"])
    except Exception as exc: print("Bridge unavailable:",exc,file=sys.stderr)

def main():
    parser=argparse.ArgumentParser(description="CloudWeft Linux native provider")
    parser.add_argument("command",choices=["run","status","check"])
    args=parser.parse_args()
    logging.basicConfig(level=logging.INFO,format="%(asctime)s %(levelname)s %(message)s",stream=sys.stdout)
    if args.command=="run": run()
    elif args.command=="status": status()
    else: print(json.dumps(Bridge("s1",alist_password()).storages(),ensure_ascii=False,indent=2))

if __name__=="__main__": main()
