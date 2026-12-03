"""Durable Linux File Provider metadata and local content store.

The Bridge owns cloud identity and remote mutation rules. This module owns
only Linux materialization, local pending data and offline namespace state.
"""
from __future__ import annotations

import errno
import os
import sqlite3
import time
import uuid
import logging
from contextlib import contextmanager
from pathlib import Path
from urllib.error import HTTPError, URLError

class Cache:
    def __init__(self, root: Path, bridge):
        self.root = root
        root.mkdir(parents=True, mode=0o700, exist_ok=True)
        self.data = root / "files"
        self.data.mkdir(mode=0o700, exist_ok=True)
        self.bridge = bridge
        self.active = {}
        self.db = sqlite3.connect(root / "metadata.sqlite", check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript("""
        CREATE TABLE IF NOT EXISTS items (
          ino INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
          parent TEXT NOT NULL, name TEXT NOT NULL, directory INTEGER NOT NULL,
          size INTEGER NOT NULL, modified INTEGER NOT NULL, version TEXT NOT NULL,
          present INTEGER NOT NULL DEFAULT 1, cached INTEGER NOT NULL DEFAULT 0,
          dirty INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
          conflict INTEGER NOT NULL DEFAULT 0, base_version TEXT,
          listed REAL NOT NULL DEFAULT 0, access REAL NOT NULL DEFAULT 0,
          next_retry REAL NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO items(ino,id,parent,name,directory,size,modified,version)
          VALUES(1,'','','',1,0,0,'');
        """)
        self.db.commit()
        # A process may have died after fsync but before updating the size.
        for row in self.db.execute('SELECT * FROM items WHERE dirty=1').fetchall():
            if self.file(row).is_file(): self.record_size(row['ino'])
            else: self.update(row['ino'], conflict=1)

    def item(self, ino):
        row = self.db.execute("SELECT * FROM items WHERE ino=? AND present=1", (ino,)).fetchone()
        if row is None:
            raise OSError(errno.ENOENT, "Item not found")
        return row

    def by_id(self, id):
        return self.db.execute("SELECT * FROM items WHERE id=?", (id,)).fetchone()

    def file(self, row):
        # Inode belongs to this local database, so server data never names files.
        return self.data / str(row["ino"])

    def update(self, ino, **values):
        with self.db:
            self.db.execute("UPDATE items SET " + ",".join(k+"=?" for k in values) + " WHERE ino=?",
                            (*values.values(), ino))

    def observe(self, entry):
        old = self.by_id(entry.id)
        if old is None:
            with self.db:
                self.db.execute("""INSERT INTO items(id,parent,name,directory,size,modified,version)
                                   VALUES(?,?,?,?,?,?,?)""",
                                (entry.id, entry.parent, entry.name, int(entry.directory),
                                 entry.size, entry.modified, entry.version))
        elif old["dirty"] or old["conflict"] or self.active.get(old["ino"], 0):
            # Never replace an open local file or the base of a pending edit.
            if entry.version != (old["base_version"] or old["version"]):
                self.update(old["ino"], conflict=1, base_version=old["base_version"] or old["version"])
        else:
            changed = old["version"] != entry.version
            if changed and old["pinned"] and old["cached"]:
                # Preserve a pinned old version until new content is safely downloaded.
                self.update(old["ino"], conflict=1, base_version=old["version"])
            else:
                if changed and old["cached"]:
                    self.file(old).unlink(missing_ok=True)
                self.update(old["ino"], parent=entry.parent, name=entry.name, directory=int(entry.directory),
                            size=entry.size, modified=entry.modified, version=entry.version,
                            cached=0 if changed else old["cached"], present=1)
        return self.by_id(entry.id)

    def children(self, parent, refresh=True):
        row = self.item(parent)
        if not row["directory"]:
            raise OSError(errno.ENOTDIR, "Not a directory")
        if refresh and (not row["listed"] or time.time()-row["listed"] >= 15):
            try:
                entries = self.bridge.entries(row["id"])
                observed = {entry.id for entry in entries}
                for entry in entries:
                    local = self.db.execute("SELECT * FROM items WHERE parent=? AND name=? AND present=1 AND id LIKE 'local-%'",
                                            (row["id"], entry.name)).fetchone()
                    if local:
                        self.update(local["ino"], conflict=1)
                        continue
                    self.observe(entry)
                for old in self.db.execute("SELECT * FROM items WHERE parent=? AND ino!=1 AND present=1", (row["id"],)).fetchall():
                    if old["id"] not in observed and not old["id"].startswith("local-"):
                        if old["dirty"] or old["pinned"] or old["conflict"]:
                            self.update(old["ino"], conflict=1)
                        else:
                            self.update(old["ino"], present=0, cached=0)
                            self.file(old).unlink(missing_ok=True)
                self.update(parent, listed=time.time())
            except (OSError, URLError, TimeoutError):
                if not row["listed"]:
                    raise
        return self.db.execute("SELECT * FROM items WHERE parent=? AND ino!=1 AND present=1 ORDER BY name",
                               (row["id"],)).fetchall()

    def find(self, parent, name):
        for row in self.children(parent):
            if row["name"] == name:
                return row
        raise OSError(errno.ENOENT, "Item not found")

    def materialize(self, ino):
        row = self.item(ino)
        file = self.file(row)
        if row["cached"] and file.is_file() and (row["dirty"] or file.stat().st_size == row["size"]):
            self.update(ino, access=time.time())
            return file
        if row["dirty"] or row["conflict"]:
            raise OSError(errno.EIO, "Pending local content missing; refusing to overwrite")
        temp = file.with_suffix(".partial")
        try:
            self.bridge.download(row["id"], temp)
            latest = self.bridge.stat(row["id"])
            if temp.stat().st_size != row["size"] or latest.version != row["version"]:
                raise OSError(errno.ESTALE, "File changed while downloading")
            os.replace(temp, file)
            self.update(ino, cached=1, access=time.time())
        finally:
            temp.unlink(missing_ok=True)
        return file

    def mark_dirty(self, ino):
        row = self.item(ino)
        if row["conflict"]:
            raise OSError(errno.ESTALE, "Resolve remote conflict before editing")
        if not row["dirty"]:
            self.update(ino, dirty=1, base_version=row["version"], next_retry=0, retries=0)

    def record_size(self, ino):
        row = self.item(ino)
        self.update(ino, size=self.file(row).stat().st_size, modified=int(time.time()), access=time.time())

    def set_pin(self, ino, enabled):
        if enabled:
            self.materialize(ino)
        self.update(ino, pinned=int(enabled))

    def evict(self, ino, unpin=False):
        row = self.item(ino)
        if row["dirty"] or row["conflict"] or self.active.get(ino,0) or (row["pinned"] and not unpin):
            raise OSError(errno.EBUSY, "Pending, pinned, open or conflicted item cannot be evicted")
        self.update(ino, cached=0, pinned=0 if unpin else row["pinned"])
        self.file(row).unlink(missing_ok=True)

    def trim(self):
        limit=int(os.environ.get("CLOUDWEFT_CACHE_BYTES",str(30*1024**3)))
        rows=self.db.execute("SELECT * FROM items WHERE cached=1 AND present=1 ORDER BY access").fetchall()
        used=sum(self.file(r).stat().st_size for r in rows if self.file(r).is_file())
        for row in rows:
            if used <= limit: break
            if row["dirty"] or row["pinned"] or row["conflict"] or self.active.get(row["ino"],0): continue
            file=self.file(row)
            size=file.stat().st_size if file.is_file() else 0
            self.evict(row["ino"])
            used-=size

    def status(self, ino):
        row = self.item(ino)
        if row["conflict"]:
            return "conflict"
        if row["dirty"]:
            return "modified"
        if row["cached"] and self.file(row).is_file() and self.file(row).stat().st_size == row["size"]:
            return "pinned" if row["pinned"] else "cached"
        return "online-only"

    def upload_one(self, ino):
        row = self.item(ino)
        if not row["dirty"] or row["conflict"]:
            return False
        try:
            if row["id"].startswith("local-"):
                updated = self.bridge.upload_new(row["parent"], row["name"], self.file(row))
            else:
                updated = self.bridge.upload(row["id"], self.file(row), row["base_version"])
            if updated.size != self.file(row).stat().st_size:
                raise OSError("Remote size does not match uploaded content")
            self.update(ino, id=updated.id, dirty=0, base_version=None, conflict=0, retries=0, next_retry=0,
                        size=updated.size, modified=updated.modified, version=updated.version)
            return True
        except HTTPError as exc:
            logging.warning("Write-back rejected for inode %s: HTTP %s %s", ino, exc.code,
                            exc.read(512).decode(errors="replace"))
            if exc.code in (404, 409, 412):
                self.update(ino, conflict=1)
                return False
        except (OSError, URLError, TimeoutError, ValueError) as exc:
            logging.warning("Write-back pending for inode %s: %s", ino, exc)
        tries = row["retries"] + 1
        self.update(ino, retries=tries, next_retry=time.time()+min(300, 2**min(tries,8)))
        return False

    def pending(self):
        return [r["ino"] for r in self.db.execute(
            "SELECT ino FROM items WHERE dirty=1 AND conflict=0 AND next_retry<=? ORDER BY ino", (time.time(),))]

    def create(self, parent, name, directory):
        row = self.item(parent)
        if directory:
            return self.observe(self.bridge.create(row["id"], name, True))
        # POSIX create precedes the first write. Keep the new inode and bytes
        # locally until close, then conditionally create the actual cloud file.
        with self.db:
            cursor = self.db.execute("""INSERT INTO items(id,parent,name,directory,size,modified,version,cached,dirty)
                                        VALUES(?,?,?,?,?,?,?,?,?)""",
                                     ("local-"+uuid.uuid4().hex,row["id"],name,0,0,int(time.time()),"",1,1))
            ino = cursor.lastrowid
            with self.file({"ino":ino}).open("xb") as out:
                out.flush()
                os.fsync(out.fileno())
        return self.item(ino)

    def remove(self, parent, name, directory):
        row = self.find(parent, name)
        if bool(row["directory"]) != directory:
            raise OSError(errno.ENOTDIR if directory else errno.EISDIR, "Wrong item type")
        if row["id"].startswith("local-") and not row["conflict"]:
            self.update(row["ino"], present=0, dirty=0, cached=0)
            self.file(row).unlink(missing_ok=True)
            return
        if row["dirty"] or row["conflict"]:
            raise OSError(errno.EBUSY, "Pending local data")
        if directory and self.children(row["ino"]):
            raise OSError(errno.ENOTEMPTY, "Directory is not empty")
        self.bridge.remove(row["id"], row["version"])
        self.update(row["ino"], present=0)
        self.file(row).unlink(missing_ok=True)

    def rename(self, old_parent, old_name, new_parent, new_name):
        row = self.find(old_parent, old_name)
        if row["dirty"] or row["conflict"]:
            raise OSError(errno.EBUSY, "Pending local data")
        destination = self.item(new_parent)
        if old_parent == new_parent and old_name == new_name:
            return
        try:
            self.find(new_parent, new_name)
        except OSError as exc:
            if exc.errno != errno.ENOENT:
                raise
        else:
            raise OSError(errno.EEXIST, "Destination already exists")
        updated = self.bridge.move(row["id"], destination["id"], new_name, row["version"])
        self.observe(updated)
        self.update(old_parent, listed=0)
        self.update(new_parent, listed=0)
