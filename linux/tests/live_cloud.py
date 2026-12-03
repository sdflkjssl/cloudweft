#!/usr/bin/env python3
"""Explicit opt-in live cloud smoke test; creates and cleans only unique test items."""
import argparse
import concurrent.futures
import os
from pathlib import Path
import time
import uuid

def wait(fn, seconds=120):
    deadline=time.monotonic()+seconds
    while time.monotonic()<deadline:
        try:
            if fn(): return
        except OSError:
            pass
        time.sleep(1)
    raise TimeoutError("Remote confirmation not received")

def test(root):
    print(root.name, "root entries", len(list(root.iterdir())), flush=True)
    directory=root/("CloudWeft-validation-"+uuid.uuid4().hex[:12])
    print(root.name,"test directory",directory.name,flush=True)
    directory.mkdir()
    file=directory/"test.txt"
    renamed=directory/"renamed.txt"
    data=b"CloudWeft native validation v1\n"
    new=b"CloudWeft native validation v2; write-back\n"
    def status(path):
        return os.getxattr(path,"user.cloudweft.status")
    try:
        file.write_bytes(data)
        wait(lambda:status(file)==b"cached")
        os.setxattr(file,"user.cloudweft.evict",b"1")
        assert status(file)==b"online-only"
        assert file.read_bytes()==data
        print(root.name,"PASS actual upload, eviction and cloud download",flush=True)
        os.setxattr(file,"user.cloudweft.pin",b"1")
        assert status(file)==b"pinned"
        file.write_bytes(new)
        wait(lambda:status(file)==b"pinned")
        os.setxattr(file,"user.cloudweft.evict",b"1")
        assert status(file)==b"online-only"
        assert file.read_bytes()==new
        print(root.name,"PASS pin, overwrite, eviction and new remote content",flush=True)
        file.rename(renamed)
        assert renamed.read_bytes()==new
        renamed.unlink()
        directory.rmdir()
        wait(lambda:not directory.exists())
        print(root.name,"PASS rename, delete and cleanup",flush=True)
    except Exception:
        print(root.name,"FAILED; preserve test directory for inspection:",directory,flush=True)
        raise

if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("roots",nargs="+",type=Path)
    args=parser.parse_args()
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(test,args.roots))
