"""Read-only safety gate for retiring the old mount implementation.

Never delete or rewrite its cache, even after migration.
"""
import json
import os
import pathlib
import subprocess
import sys

def main():
    home=pathlib.Path.home()
    config=pathlib.Path(os.environ.get("CLOUDWEFT_CONFIG_DIR",home/".config/cloudweft"))
    cache=pathlib.Path(os.environ.get("CLOUDWEFT_CACHE_DIR",home/".cache/cloudweft"))
    roots=json.loads((config/"roots.json").read_text()) if (config/"roots.json").exists() else {}
    legacy=cache/"rclone"/"vfsMeta"
    dirty=bad=0
    for file in legacy.rglob("*"):
        if not file.is_file(): continue
        try:
            if json.loads(file.read_text()).get("Dirty"): dirty+=1
        except (ValueError,OSError): bad+=1
    if dirty or bad:
        raise SystemExit(f"Legacy cache has {dirty} pending and {bad} unreadable entries; flush or recover before migration.")
    mounted=json.loads(subprocess.check_output(["findmnt","-J","-t","fuse.rclone","-o","TARGET"],text=True)) if subprocess.run(["findmnt","-rn","-t","fuse.rclone"],stdout=subprocess.DEVNULL).returncode==0 else {"filesystems":[]}
    for mount in mounted.get("filesystems",[]):
        target=mount["target"]
        if target not in roots.values(): continue
        if subprocess.run(["fuser","-m",target],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0:
            raise SystemExit("Close applications using "+target+" before migration.")
    print("Legacy cache safety check passed; cached files will be retained.")

if __name__=="__main__": main()
