#!/usr/bin/env python3
"""Real isolated AList -> shared Bridge -> native FUSE regression."""
import json
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import time
from urllib.request import Request, urlopen

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "linux"))
from bridge_client import Bridge

def port():
    with socket.socket() as s:
        s.bind(("127.0.0.1",0))
        return s.getsockname()[1]

def wait(predicate, seconds=30):
    deadline=time.monotonic()+seconds
    while time.monotonic()<deadline:
        try:
            if predicate(): return
        except (OSError, ValueError): pass
        time.sleep(.2)
    raise AssertionError("Timed out waiting for "+str(predicate))

def call(base, endpoint, payload=None, token=None):
    req=Request(base+endpoint,data=None if payload is None else json.dumps(payload).encode(),
                headers={"Content-Type":"application/json", **({"Authorization":token} if token else {})})
    with urlopen(req, timeout=5) as r: result=json.load(r)
    assert result["code"]==200, result.get("message")
    return result.get("data")

def main():
    binary=pathlib.Path(os.environ.get("CLOUDWEFT_ALIST_BINARY", str(pathlib.Path.home()/".local/bin/cloudweft-alist")))
    with tempfile.TemporaryDirectory(prefix="cloudweft-native-") as name:
        root=pathlib.Path(name)
        data=root/"alist"; data.mkdir()
        source=root/"source"; source.mkdir()
        target=root/"mount"; target.mkdir()
        (source/"hello.txt").write_text("original")
        (source/"alias-source.txt").write_text("alias fixture")
        (source/"folder").mkdir()
        (source/"folder"/"nested.txt").write_text("nested")
        subprocess.run([sys.executable,str(ROOT/"linux/alist_init.py"),str(binary),str(data),str(root/"alist-admin-pass.txt")],check=True)
        config=data/"config.json"
        obj=json.loads(config.read_text())
        ap,bp=port(),port()
        obj["scheme"].update(address="127.0.0.1",http_port=ap,https_port=-1)
        obj["database"]["db_file"]=str(data/"data.db")
        config.write_text(json.dumps(obj))
        abase=f"http://127.0.0.1:{ap}"; bbase=f"http://127.0.0.1:{bp}"
        password=(root/"alist-admin-pass.txt").read_text().strip()
        processes=[]
        log=(root/"run.log").open("w+")
        def start(args,env=None):
            p=subprocess.Popen(args,env=env,stdout=log,stderr=log)
            processes.append(p); return p
        def stop(p):
            if p.poll() is None:
                p.terminate()
                try:p.wait(8)
                except subprocess.TimeoutExpired:p.kill();p.wait()
        try:
            alist=start([str(binary),"server","--data",str(data)])
            wait(lambda:urlopen(abase+"/ping",timeout=1).read()==b"pong")
            token=call(abase,"/api/auth/login",{"username":"admin","password":password})["token"]
            call(abase,"/api/admin/storage/create",{"mount_path":"/quark","driver":"Local",
                 "remark":"test","webdav_policy":"native_proxy","cache_expiration":0,
                 "addition":json.dumps({"root_folder_path":str(source),"show_hidden":True})},token)
            sid="s"+str(call(abase,"/api/admin/storage/list",token=token)["content"][0]["id"])
            # Simulate both installed namespaces having conflicting opaque IDs.
            for name,ids in [(f"fp-idmap-{sid}.json",{"f1":"hello.txt","f2":"folder","f3":"alias-source.txt"}),
                             ("fp-idmap.json",{"f1":"alias-source.txt","f2":"hello.txt","f3":"folder"})]:
                (root/name).write_text(json.dumps({"idToPath":ids,"pathToId":{p:i for i,p in ids.items()},"nextId":5}))
            bridge_args=["node",str(ROOT/"shared/bridge/alist-bridge.js"),"--port",str(bp),"--alist",abase]
            bridge_env={**os.environ,"FP_DATA_DIR":str(root)}
            bridge=start(bridge_args,bridge_env)
            client=Bridge(sid,password,bbase)
            wait(lambda:client.storages())
            alias=Bridge("quark",password,bbase)
            assert client.child("","hello.txt").id=="f1"
            assert alias.child("","hello.txt").id=="f2"
            assert alias.child("","alias-source.txt").id=="f1"
            source_entry=alias.stat("f1")
            with alias.request("MOVE",alias.url("f1"),headers={"Destination":client.url("","alias-renamed.txt"),"Overwrite":"F","X-CloudWeft-Base-Version":source_entry.version}):pass
            assert client.stat("f3").name=="alias-renamed.txt"
            assert alias.stat("f1").name=="alias-renamed.txt"
            client.remove("f3",client.stat("f3").version)
            from urllib.error import HTTPError
            try:alias.stat("f1")
            except HTTPError as e:assert e.code==404
            else:raise AssertionError("Deleted legacy identity unexpectedly resolved")
            print("PASS shared identity authority with conflicting legacy aliases",flush=True)
            mount_args=[sys.executable,str(ROOT/"linux/native_mount.py"),sid,str(target),str(root/"cache"),
                        "--password-file",str(root/"alist-admin-pass.txt"),"--bridge",bbase]
            mount=start(mount_args)
            wait(lambda:os.path.ismount(target))
            assert (target/"hello.txt").read_text()=="original"
            assert (target/"folder"/"nested.txt").read_text()=="nested"
            print("PASS native mount, directory, download",flush=True)
            os.setxattr(target/"hello.txt","user.cloudweft.pin",b"1")
            assert os.getxattr(target/"hello.txt","user.cloudweft.status")==b"pinned"
            stop(bridge)
            assert (target/"hello.txt").read_text()=="original"
            (target/"hello.txt").write_text("offline edit")
            assert os.getxattr(target/"hello.txt","user.cloudweft.status")==b"modified"
            (target/"offline-new.txt").write_text("created offline")
            assert os.getxattr(target/"offline-new.txt","user.cloudweft.status")==b"modified"
            assert not (source/"offline-new.txt").exists()
            # Remount while the bridge is down: persistent content and metadata survive.
            subprocess.run(["fusermount3","-u",str(target)],check=True)
            mount.wait(10)
            mount=start(mount_args)
            wait(lambda:os.path.ismount(target))
            assert (target/"hello.txt").read_text()=="offline edit"
            assert (target/"offline-new.txt").read_text()=="created offline"
            print("PASS pinned offline read, edit, local create, process restart",flush=True)
            bridge=start(bridge_args,bridge_env)
            wait(lambda:client.storages())
            assert alias.stat("f2").name=="hello.txt"
            wait(lambda:(source/"hello.txt").read_text()=="offline edit")
            wait(lambda:(source/"offline-new.txt").read_text()=="created offline")
            wait(lambda:os.getxattr(target/"offline-new.txt","user.cloudweft.status")==b"cached")
            wait(lambda:os.getxattr(target/"hello.txt","user.cloudweft.status")==b"pinned")
            os.setxattr(target/"hello.txt","user.cloudweft.pin",b"0")
            os.setxattr(target/"hello.txt","user.cloudweft.evict",b"1")
            assert os.getxattr(target/"hello.txt","user.cloudweft.status")==b"online-only"
            assert (target/"hello.txt").read_text()=="offline edit"
            assert any(p.read_bytes()==b"original" for p in (root/"snapshots").glob("*/*.data"))
            print("PASS durable upload, prior snapshot and eviction",flush=True)
            (target/"new.txt").write_text("new")
            wait(lambda:(source/"new.txt").read_text()=="new")
            wait(lambda:os.getxattr(target/"new.txt","user.cloudweft.status")==b"cached")
            (target/"new.txt").rename(target/"renamed.txt")
            assert (source/"renamed.txt").read_text()=="new"
            (target/"renamed.txt").unlink()
            assert not (source/"renamed.txt").exists()
            (target/"newdir").mkdir()
            (target/"newdir").rmdir()
            print("PASS create, rename, delete, mkdir and rmdir",flush=True)
            stop(bridge)
            (target/"hello.txt").write_text("local divergent")
            (source/"hello.txt").write_text("external changed version")
            bridge=start(bridge_args,bridge_env)
            wait(lambda:client.storages())
            wait(lambda:os.getxattr(target/"hello.txt","user.cloudweft.status")==b"conflict")
            assert (source/"hello.txt").read_text()=="external changed version"
            assert (target/"hello.txt").read_text()=="local divergent"
            print("PASS conflict retains both local and remote",flush=True)
        except BaseException:
            log.flush(); log.seek(0); print(log.read()[-12000:],file=sys.stderr)
            raise
        finally:
            if os.path.ismount(target): subprocess.run(["fusermount3","-u",str(target)],check=False)
            for p in reversed(processes):stop(p)
            log.close()

if __name__=="__main__":
    main()
