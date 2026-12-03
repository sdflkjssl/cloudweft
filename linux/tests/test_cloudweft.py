import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import cloudweft

class LinuxCloudWeftTest(unittest.TestCase):
    def test_storage_identity_and_display(self):
        one=cloudweft.Storage.from_bridge({"id":"s3","mountPath":"/baidu","displayName":"百度网盘","status":"work"})
        self.assertEqual((one.sid,one.display,one.mount),("s3","百度网盘","/baidu"))

    def test_same_name_separate_storage_ids(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)/"CloudWeft"
            root.mkdir()
            with patch.object(cloudweft,"MOUNT_ROOT",root),patch.object(cloudweft,"CONFIG",Path(temp)/"config"):
                mappings={}
                a=cloudweft.Storage("s2","quark","/quark","work")
                b=cloudweft.Storage("s9","quark","/other","work")
                first=cloudweft.choose_root(a,mappings)
                second=cloudweft.choose_root(b,mappings)
                self.assertEqual(first.name,"quark")
                self.assertEqual(second.name,"quark (s9)")
                self.assertEqual(cloudweft.choose_root(a,cloudweft.load_roots()),first)

    def test_unowned_folder_preserved(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)
            (root/"baidu").mkdir()
            (root/"baidu"/"local.txt").write_text("keep")
            with patch.object(cloudweft,"MOUNT_ROOT",root),patch.object(cloudweft,"CONFIG",root/"config"):
                chosen=cloudweft.choose_root(cloudweft.Storage("s4","baidu","/baidu","work"),{})
                self.assertEqual(chosen.name,"baidu (s4)")
                self.assertEqual((root/"baidu"/"local.txt").read_text(),"keep")

    def test_temporary_bridge_error_preserves_existing_mount(self):
        class Running:
            def poll(self): return None
        with tempfile.TemporaryDirectory() as temp:
            with patch.object(cloudweft,"CONFIG",Path(temp)):
                supervisor=cloudweft.Supervisor()
                supervisor.children["s2"]=(Running(),Path(temp)/"quark",object())
                with patch.object(cloudweft,"alist_password",return_value="test"), \
                     patch.object(cloudweft.Bridge,"storages",side_effect=OSError("offline")), \
                     patch.object(cloudweft,"terminate_mount") as terminate:
                    with self.assertRaises(OSError):supervisor.reconcile()
                    self.assertIn("s2",supervisor.children)
                    terminate.assert_not_called()

    def test_invalid_display_sanitized(self):
        item=cloudweft.Storage.from_bridge({"id":"s11","mountPath":"/path","displayName":"../x/y\n"})
        self.assertNotIn("/",item.display)
        self.assertNotIn("\n",item.display)

if __name__=="__main__":unittest.main()
