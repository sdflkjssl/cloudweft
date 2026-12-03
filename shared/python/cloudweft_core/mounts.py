"""Resolve configured native mount identities without coupling to a cloud vendor."""
from __future__ import annotations
import json
import os
import re
import subprocess
from pathlib import Path

def roots(config_dir: Path | None = None):
    config=Path(config_dir or os.environ.get("CLOUDWEFT_CONFIG_DIR",Path.home()/".config/cloudweft"))
    value=json.loads((config/"roots.json").read_text("utf-8"))
    if not isinstance(value,dict):
        raise ValueError("Invalid native mount registry")
    return {sid:Path(os.path.abspath(root)) for sid,root in value.items()
            if isinstance(sid,str) and re.fullmatch(r"s[0-9]+",sid) and isinstance(root,str)}

def locate(path, *, registry=None):
    normalized=Path(os.path.abspath(path))
    matches=[(sid,root) for sid,root in (roots() if registry is None else registry).items()
             if normalized.is_relative_to(root)]
    if not matches:return None
    sid,root=max(matches,key=lambda pair:len(pair[1].parts))
    return sid,normalized.relative_to(root)

def mounted_storage_id(path, *, config_dir=None):
    """A configured directory alone never proves that the storage is mounted."""
    normalized=Path(os.path.abspath(path))
    try:
        registry=roots(config_dir)
        result=subprocess.run(
            ["findmnt","--json","-T",str(normalized),"-o","TARGET,SOURCE,FSTYPE"],
            capture_output=True,text=True,timeout=5,check=True)
        for mount in json.loads(result.stdout)["filesystems"]:
            match=re.fullmatch(r"cloudweft_(s[0-9]+)",mount.get("source",""))
            if not match or mount.get("fstype") not in ("fuse","fuse.cloudweft"):
                continue
            sid=match.group(1)
            target=Path(os.path.abspath(mount["target"]))
            if registry.get(sid)==target and normalized.is_relative_to(target):
                return sid
    except (OSError,ValueError,TypeError,AttributeError,KeyError,subprocess.SubprocessError):
        pass
    raise OSError("Configured native cloud mount is unavailable")
