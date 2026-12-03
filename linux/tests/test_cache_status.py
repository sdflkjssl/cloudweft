import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from native_cache import Cache
from bridge_client import Entry
import cache_status

class CacheStatusTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        self.mount=self.root/"CloudWeft"/"quark"
        self.mount.mkdir(parents=True)
        self.config=self.root/"roots.json"
        self.config.write_text(json.dumps({"s2":str(self.mount)}))
        self.cache=self.root/"cache"
        self.store=Cache(self.cache/"native"/"s2",None)
        self.addCleanup(self.store.db.close)
        self.row=self.store.observe(Entry("f1","","hello.txt",False,10,1,"v1"))
        self.ino=self.row["ino"]

    def state(self,name="hello.txt"):
        return cache_status.state(str(self.mount/name),roots_path=self.config,cache_dir=self.cache)

    def materialize(self):
        self.store.file(self.row).write_bytes(b"abcdefghij")
        self.store.update(self.ino,cached=1)

    def test_online_only(self):
        self.assertEqual(self.state(),"online-only")
    def test_actual_cached_content(self):
        self.materialize()
        self.assertEqual(self.state(),"cached")
    def test_pin_and_eviction_guard(self):
        self.materialize()
        self.store.set_pin(self.ino,True)
        self.assertEqual(self.state(),"pinned")
        with self.assertRaises(OSError):self.store.evict(self.ino)
        self.store.evict(self.ino,unpin=True)
        self.assertEqual(self.state(),"online-only")
    def test_size_mismatch(self):
        self.materialize()
        self.store.file(self.row).write_bytes(b"partial")
        self.assertEqual(self.state(),"online-only")
    def test_dirty_and_conflict_survive(self):
        self.materialize()
        self.store.mark_dirty(self.ino)
        self.assertEqual(self.state(),"modified")
        with self.assertRaises(OSError):self.store.evict(self.ino,unpin=True)
        self.store.observe(Entry("f1","","hello.txt",False,11,2,"v2"))
        self.assertEqual(self.state(),"conflict")
        self.assertEqual(self.store.file(self.row).read_bytes(),b"abcdefghij")
    def test_dirty_missing_content_same_status_in_both_adapters(self):
        self.materialize()
        self.store.mark_dirty(self.ino)
        self.store.file(self.row).unlink()
        self.assertEqual(self.state(),"conflict")
        self.assertEqual(self.store.status(self.ino),self.state())
    def test_outside(self):
        self.assertIsNone(self.state("../private.txt"))
    def test_cache_missing(self):
        self.materialize()
        self.store.file(self.row).unlink()
        self.assertEqual(self.state(),"online-only")

if __name__=="__main__":unittest.main()
