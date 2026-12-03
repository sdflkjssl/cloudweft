"""Read-only local projection of native provider metadata for Nautilus."""
from __future__ import annotations
import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path

HOME=Path.home()
CONFIG=Path(os.environ.get("CLOUDWEFT_CONFIG_DIR",HOME/".config/cloudweft"))
CACHE=Path(os.environ.get("CLOUDWEFT_CACHE_DIR",HOME/".cache/cloudweft"))

def locate(path, *, roots_path=None):
    try: roots=json.loads((roots_path or CONFIG/"roots.json").read_text())
    except (OSError,ValueError): return None
    if not isinstance(roots,dict): return None
    normalized=os.path.abspath(path)
    for sid,root in roots.items():
        if not isinstance(sid,str) or not sid.startswith("s") or not sid[1:].isdigit() or not isinstance(root,str):
            continue
        root=os.path.abspath(root)
        try:
            if os.path.commonpath((normalized,root))==root:
                return sid,Path(os.path.relpath(normalized,root))
        except ValueError: pass
    return None

def state(path, *, is_directory=False, roots_path=None, cache_dir=None):
    match=locate(path,roots_path=roots_path)
    if match is None: return None
    sid,relative=match
    if is_directory: return "online-only"
    root=(cache_dir or CACHE)/"native"/sid
    try:
        with closing(sqlite3.connect((root/"metadata.sqlite").as_uri()+"?mode=ro",uri=True,timeout=.05)) as db:
            db.row_factory=sqlite3.Row
            parent=""
            row=None
            for name in relative.parts:
                row=db.execute("SELECT * FROM items WHERE parent=? AND name=? AND present=1 AND ino!=1",
                               (parent,name)).fetchone()
                if row is None: return "online-only"
                parent=row["id"]
            if row is None: return "online-only"
            if row["conflict"]: return "conflict"
            file=root/"files"/str(row["ino"])
            if row["dirty"]:
                return "modified" if file.is_file() else "conflict"
            if row["cached"] and file.is_file() and file.stat().st_size==row["size"]:
                return "pinned" if row["pinned"] else "cached"
            return "online-only"
    except (OSError,sqlite3.Error,ValueError): return "online-only"
