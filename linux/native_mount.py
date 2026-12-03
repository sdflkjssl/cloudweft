#!/usr/bin/env python3
"""Linux native File Provider: FUSE is only an OS adapter to the common Bridge."""
from __future__ import annotations

import argparse
import errno
import os
import signal
import stat
import sys
import time
from pathlib import Path
from urllib.error import HTTPError

import pyfuse3
import trio

from bridge_client import Bridge
from native_cache import Cache

SMALL_FILE = 64 * 1024 * 1024

def fuse_error(exc):
    if isinstance(exc, HTTPError):
        return {401: errno.EACCES, 403: errno.EACCES, 404: errno.ENOENT,
                409: errno.EEXIST, 412: errno.ESTALE, 507: errno.ENOSPC}.get(exc.code, errno.EIO)
    if isinstance(exc, OSError) and isinstance(exc.errno, int):
        return exc.errno
    return errno.EIO

class Provider(pyfuse3.Operations):
    def __init__(self, cache):
        super().__init__()
        self.cache = cache
        self.lock = trio.Lock()
        self.handles = {}
        self.directories = {}
        self.counter = 1
        self.enable_writeback_cache = False

    async def perform(self, fn, *args):
        async with self.lock:
            try:
                return await trio.to_thread.run_sync(fn, *args)
            except Exception as exc:
                if isinstance(exc, pyfuse3.FUSEError):
                    raise
                raise pyfuse3.FUSEError(fuse_error(exc)) from exc

    def attr(self, row):
        result = pyfuse3.EntryAttributes()
        result.st_ino = row["ino"]
        result.st_mode = (stat.S_IFDIR | 0o755) if row["directory"] else (stat.S_IFREG | 0o644)
        result.st_nlink = 2 if row["directory"] else 1
        result.st_uid, result.st_gid = os.getuid(), os.getgid()
        result.st_size = 0 if row["directory"] else row["size"]
        result.st_blksize = 4096
        result.st_blocks = (result.st_size + 511) // 512 if row["cached"] else 0
        result.st_atime_ns = result.st_mtime_ns = result.st_ctime_ns = row["modified"] * 1000000000
        result.entry_timeout = 1
        result.attr_timeout = 1
        return result

    async def getattr(self, inode, ctx=None):
        return self.attr(await self.perform(self.cache.item, inode))

    async def lookup(self, parent_inode, name, ctx=None):
        if name == b".":
            return await self.getattr(parent_inode)
        if name == b"..":
            row = await self.perform(self.cache.item, parent_inode)
            parent = await self.perform(self.cache.by_id, row["parent"])
            return self.attr(parent)
        return self.attr(await self.perform(self.cache.find, parent_inode, os.fsdecode(name)))

    def new_handle(self):
        result = self.counter
        self.counter += 1
        return result

    async def opendir(self, inode, ctx):
        rows = await self.perform(self.cache.children, inode)
        fh = self.new_handle()
        self.directories[fh] = rows
        return fh

    async def readdir(self, fh, start_id, token):
        for index, row in enumerate(self.directories[fh][start_id:], start_id + 1):
            if not pyfuse3.readdir_reply(token, os.fsencode(row["name"]), self.attr(row), index):
                break

    async def releasedir(self, fh):
        self.directories.pop(fh, None)

    def open_sync(self, ino, flags):
        row = self.cache.item(ino)
        if row["directory"]:
            raise OSError(errno.EISDIR, "Directory")
        writable = (flags & os.O_ACCMODE) != os.O_RDONLY
        fd = None
        if writable or row["cached"] or row["size"] <= SMALL_FILE:
            file = self.cache.materialize(ino)
            fd = os.open(file, os.O_RDWR if writable else os.O_RDONLY)
        if writable and flags & os.O_TRUNC:
            try:
                self.cache.mark_dirty(ino)
                os.ftruncate(fd, 0)
                os.fsync(fd)
                self.cache.record_size(ino)
            except Exception:
                os.close(fd)
                raise
        fh = self.new_handle()
        self.handles[fh] = (ino, fd, writable, flags)
        self.cache.active[ino] = self.cache.active.get(ino, 0) + 1
        result = pyfuse3.FileInfo(fh=fh)
        result.direct_io = True
        return result

    async def open(self, inode, flags, ctx):
        return await self.perform(self.open_sync, inode, flags)

    def create_sync(self, parent, name, flags):
        try:
            self.cache.find(parent, name)
        except OSError as exc:
            if exc.errno != errno.ENOENT:
                raise
        else:
            raise OSError(errno.EEXIST, "File already exists")
        row = self.cache.create(parent, name, False)
        # Newly created file is known empty; establish local content without
        # depending on eventual remote GET visibility.
        if row["size"] != 0:
            raise OSError(errno.EIO, "New file is not empty")
        file = self.cache.file(row)
        with file.open("wb") as out:
            out.flush()
            os.fsync(out.fileno())
        self.cache.update(row["ino"], cached=1)
        return self.open_sync(row["ino"], flags), self.attr(self.cache.item(row["ino"]))

    async def create(self, parent_inode, name, mode, flags, ctx):
        return await self.perform(self.create_sync, parent_inode, os.fsdecode(name), flags)

    def read_sync(self, fh, offset, size):
        ino, fd, _, _ = self.handles[fh]
        row = self.cache.item(ino)
        if fd is not None:
            return os.pread(fd, size, offset)
        length = min(size, max(0, row["size"]-offset))
        return self.cache.bridge.read(row["id"], offset, length)

    async def read(self, fh, off, size):
        return await self.perform(self.read_sync, fh, off, size)

    def write_sync(self, fh, offset, data):
        ino, fd, writable, flags = self.handles[fh]
        if not writable or fd is None:
            raise OSError(errno.EBADF, "Read-only handle")
        self.cache.mark_dirty(ino)
        if flags & os.O_APPEND:
            offset = os.fstat(fd).st_size
        length = os.pwrite(fd, data, offset)
        os.fsync(fd)
        self.cache.record_size(ino)
        return length

    async def write(self, fh, off, buf):
        return await self.perform(self.write_sync, fh, off, bytes(buf))

    def truncate(self, inode, size, fh):
        file = self.cache.materialize(inode)
        self.cache.mark_dirty(inode)
        fd = os.open(file, os.O_RDWR) if fh is None else self.handles[fh][1]
        if fd is None:
            raise OSError(errno.EBADF, "No local content")
        try:
            os.ftruncate(fd, size)
            os.fsync(fd)
            self.cache.record_size(inode)
        finally:
            if fh is None:
                os.close(fd)
        return self.attr(self.cache.item(inode))

    async def setattr(self, inode, attr, fields, fh, ctx):
        if fields.update_size:
            return await self.perform(self.truncate, inode, attr.st_size, fh)
        # The backend only supports content and namespace, not Unix ownership.
        if fields.update_uid or fields.update_gid or fields.update_mode:
            raise pyfuse3.FUSEError(errno.EOPNOTSUPP)
        return await self.getattr(inode)

    def flush_sync(self, fh):
        _, fd, _, _ = self.handles[fh]
        if fd is not None:
            os.fsync(fd)

    async def flush(self, fh):
        await self.perform(self.flush_sync, fh)

    async def fsync(self, fh, datasync):
        await self.flush(fh)

    def release_sync(self, fh):
        ino, fd, _, _ = self.handles.pop(fh)
        if fd is not None:
            os.close(fd)
        self.cache.active[ino] -= 1
        if not self.cache.active[ino]: del self.cache.active[ino]

    async def release(self, fh):
        await self.perform(self.release_sync, fh)

    async def mkdir(self, parent_inode, name, mode, ctx):
        row = await self.perform(self.cache.create, parent_inode, os.fsdecode(name), True)
        return self.attr(row)

    def remove_sync(self, parent, name, directory):
        row = self.cache.find(parent, name)
        if any(h[0] == row["ino"] for h in self.handles.values()):
            raise OSError(errno.EBUSY, "Open file")
        self.cache.remove(parent, name, directory)

    async def unlink(self, parent_inode, name, ctx):
        await self.perform(self.remove_sync, parent_inode, os.fsdecode(name), False)

    async def rmdir(self, parent_inode, name, ctx):
        await self.perform(self.remove_sync, parent_inode, os.fsdecode(name), True)

    async def rename(self, parent_inode_old, name_old, parent_inode_new, name_new, flags, ctx):
        if flags & ~1:
            raise pyfuse3.FUSEError(errno.EOPNOTSUPP)
        await self.perform(self.cache.rename, parent_inode_old, os.fsdecode(name_old),
                           parent_inode_new, os.fsdecode(name_new))

    async def listxattr(self, inode, ctx):
        return [b"user.cloudweft.status", b"user.cloudweft.pin"]

    async def getxattr(self, inode, name, ctx):
        if name == b"user.cloudweft.status":
            return (await self.perform(self.cache.status, inode)).encode()
        if name == b"user.cloudweft.pin":
            return str((await self.perform(self.cache.item, inode))["pinned"]).encode()
        raise pyfuse3.FUSEError(errno.ENODATA)

    def setxattr_sync(self, ino, name, value):
        if name == b"user.cloudweft.pin" and value in (b"0", b"1"):
            self.cache.set_pin(ino, value == b"1")
        elif name == b"user.cloudweft.evict" and value == b"1":
            if any(h[0] == ino for h in self.handles.values()):
                raise OSError(errno.EBUSY, "Open file")
            self.cache.evict(ino, unpin=True)
        else:
            raise OSError(errno.EOPNOTSUPP, "Unknown attribute")

    async def setxattr(self, inode, name, value, ctx):
        await self.perform(self.setxattr_sync, inode, name, value)

    async def statfs(self, ctx):
        source = os.statvfs(self.cache.root)
        result = pyfuse3.StatvfsData()
        for field in ("f_bsize","f_frsize","f_blocks","f_bfree","f_bavail","f_files","f_ffree","f_favail","f_namemax"):
            setattr(result, field, getattr(source, field))
        return result

    def upload_pending(self):
        busy = {h[0] for h in self.handles.values() if h[2]}
        for ino in self.cache.pending():
            if ino not in busy:
                self.cache.upload_one(ino)
        self.cache.trim()

    async def retry_loop(self):
        while True:
            try:
                await self.perform(self.upload_pending)
            except pyfuse3.FUSEError as exc:
                print("CloudWeft write-back:", exc, file=sys.stderr, flush=True)
            await trio.sleep(2)

async def serve(provider):
    async with trio.open_nursery() as nursery:
        nursery.start_soon(provider.retry_loop)
        try:
            await pyfuse3.main()
        finally:
            nursery.cancel_scope.cancel()

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("provider")
    parser.add_argument("mount", type=Path)
    parser.add_argument("cache", type=Path)
    parser.add_argument("--password-file", type=Path, required=True)
    parser.add_argument("--bridge", default=os.environ.get("CLOUDWEFT_BRIDGE_URL", "http://127.0.0.1:8081"))
    args = parser.parse_args()
    os.umask(0o077)
    bridge = Bridge(args.provider, args.password_file.read_text().strip(), args.bridge)
    cache = Cache(args.cache, bridge)
    provider = Provider(cache)
    options = set(pyfuse3.default_options)
    options.update({"fsname=cloudweft_" + args.provider, "default_permissions"})
    pyfuse3.init(provider, str(args.mount), options)
    try:
        trio.run(serve, provider)
    finally:
        pyfuse3.close(unmount=True)

if __name__ == "__main__":
    main()
