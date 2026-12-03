import json
import sys
import tempfile
import unittest
from contextlib import nullcontext
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from cloudweft_core.bridge import Entry
from cloudweft_core.paths import PathStore, segments
from cloudweft_core.journal import RevisionJournal, key, digest
from cloudweft_core.mounts import mounted_storage_id

class MemoryBridge:
    def __init__(self):
        self.rows={}
        self.counter=0
    def url(self):return "http://localhost/dav/s1"
    def path_url(self,relative=""):return self.url()+("/"+relative if relative else "")
    def stat_path(self,relative):
        parent=""
        row=None
        for name in segments(relative):
            row=self.child(parent,name)
            parent=row.id
        return row
    def child(self,parent,name):
        try:return self.rows[(parent,name)]
        except KeyError:raise HTTPError(self.url(),404,"Not found",{},None)
    def _put(self,parent,name,directory,size=0):
        self.counter+=1
        row=Entry(str(self.counter),parent,name,directory,size,0,str(self.counter))
        self.rows[(parent,name)]=row
        return row
    def create(self,parent,name,directory):return self._put(parent,name,directory)
    def upload_new(self,parent,name,source):return self._put(parent,name,False,source.stat().st_size)
    def upload(self,item,source,version):
        row=next(v for v in self.rows.values() if v.id==item)
        if row.version!=version:raise HTTPError(self.url(),412,"Changed",{},None)
        return self._put(row.parent,row.name,False,source.stat().st_size)

class CoreTest(unittest.TestCase):
    def test_path_store_versions(self):
        bridge=MemoryBridge()
        store=PathStore(bridge,"example/root")
        with tempfile.TemporaryDirectory() as t:
            file=Path(t)/"content";file.write_bytes(b"first")
            created=store.put(file,"folder/item")
            self.assertEqual(store.stat("folder/item"),created)
            with self.assertRaises(FileExistsError):store.put(file,"folder/item")
            file.write_bytes(b"second")
            with self.assertRaises(HTTPError):store.put(file,"folder/item",base_version="stale")
            updated=store.put(file,"folder/item",base_version=created.version)
            self.assertEqual(updated.size,6)
            self.assertEqual(store.url("folder/item"),"http://localhost/dav/s1/example/root/folder/item")
            for value in ("../x","a//b","/x","a/./b"):
                with self.assertRaises(ValueError):segments(value)
    def test_legacy_revision_marker_and_newer_write(self):
        def relative(raw):
            segments(raw)
            return raw
        def resolve(root,raw):
            return root/relative(raw)
        def atomic_write(target,data):
            target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(data)
        journal=RevisionJournal(relative_path=relative,resolve_path=resolve,atomic_write=atomic_write,document_lock=lambda target:nullcontext())
        with tempfile.TemporaryDirectory() as t:
            root=Path(t)/"files";root.mkdir();queue=Path(t)/"journal";queue.mkdir()
            file=root/"item";file.write_bytes(b"old")
            marker=queue/key("item")
            marker.write_text(json.dumps({"path":"item","sha256":digest(b"old")}))
            def send(snapshot,rel):
                self.assertEqual(snapshot.read_bytes(),b"old")
                journal.save(root,queue,file,b"new")
            result=journal.drain_pending(root,queue,send)
            self.assertEqual(result["still_pending"],1)
            self.assertEqual(json.loads(marker.read_text())["sha256"],digest(b"new"))
            def fail(snapshot,rel):raise OSError("disconnected")
            self.assertEqual(journal.drain_pending(root,queue,fail)["still_pending"],1)
            self.assertEqual(journal.drain_pending(root,queue,lambda p,r:self.assertEqual(p.read_bytes(),b"new"))["still_pending"],0)
    def test_mount_identity(self):
        with tempfile.TemporaryDirectory() as t:
            root=Path(t)/"mount";root.mkdir()
            (Path(t)/"roots.json").write_text(json.dumps({"s1":str(root)}))
            def response(source,kind,target):
                return CompletedProcess([],0,json.dumps({"filesystems":[{"source":source,"fstype":kind,"target":str(target)}]}),"")
            with patch("subprocess.run",return_value=response("cloudweft_s1","fuse",root)):
                self.assertEqual(mounted_storage_id(root,config_dir=Path(t)),"s1")
            with patch("subprocess.run",return_value=response("cloudweft_s2","fuse",root)):
                with self.assertRaises(OSError):mounted_storage_id(root,config_dir=Path(t))
            with patch("subprocess.run",return_value=response("local","ext4",root)):
                with self.assertRaises(OSError):mounted_storage_id(root,config_dir=Path(t))
if __name__=="__main__":unittest.main()
