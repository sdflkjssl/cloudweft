"""Path-oriented binding built on the same identity/version-aware Bridge client."""
from __future__ import annotations
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote

def segments(relative):
    if not isinstance(relative,str) or "\x00" in relative or "\\" in relative:
        raise ValueError("Invalid relative storage path")
    parts=relative.split("/") if relative else []
    if any(part in ("",".","..") for part in parts):
        raise ValueError("Invalid relative storage path")
    return parts

class PathStore:
    def __init__(self,bridge,root=""):
        self.bridge=bridge
        self.root=tuple(segments(root))

    def url(self,relative=""):
        parts=(*self.root,*segments(relative))
        return self.bridge.url()+("/"+"/".join(quote(part,safe="") for part in parts) if parts else "")

    def _child(self,parent,name):
        try:
            return self.bridge.child(parent,name)
        except HTTPError as error:
            if error.code==404:
                error.close()
                return None
            raise

    def _directory(self,parts,create=False):
        parent=""
        for name in parts:
            entry=self._child(parent,name)
            if entry is None:
                if not create:return None
                try:
                    entry=self.bridge.create(parent,name,True)
                except HTTPError as error:
                    if error.code not in (405,409,412):raise
                    entry=self._child(parent,name)
                    if entry is None:raise
            if not entry.directory:
                raise NotADirectoryError(name)
            parent=entry.id
        return parent

    def stat(self,relative):
        parts=(*self.root,*segments(relative))
        if not parts:return self.bridge.stat("")
        parent=self._directory(parts[:-1])
        return None if parent is None else self._child(parent,parts[-1])

    def ensure_directory(self,relative=""):
        return self._directory((*self.root,*segments(relative)),create=True)

    def put(self,source: Path,relative,*,base_version=None,replace_observed=False):
        """Create conditionally; replace only an explicit or freshly observed version.

        A consumer must opt into replacing the currently observed replica. For
        bidirectional editing it supplies the version from the original read.
        """
        parts=segments(relative)
        if not parts:raise ValueError("A file path is required")
        parent=self.ensure_directory("/".join(parts[:-1]))
        old=self._child(parent,parts[-1])
        if old is None:
            if base_version is not None:raise FileNotFoundError(relative)
            updated=self.bridge.upload_new(parent,parts[-1],source)
        else:
            if old.directory:raise IsADirectoryError(relative)
            if base_version is None and not replace_observed:
                raise FileExistsError(relative)
            updated=self.bridge.upload(old.id,source,old.version if replace_observed and base_version is None else base_version)
        if updated.size!=source.stat().st_size:
            raise OSError("Remote content size does not match submitted revision")
        return updated

    def move(self,source,destination):
        src=segments(source);dst=segments(destination)
        if not src or not dst or src==dst or dst[:len(src)]==src:
            raise ValueError("Invalid move")
        existing=self.stat(source)
        if existing is None:raise FileNotFoundError(source)
        parent=self.ensure_directory("/".join(dst[:-1]))
        return self.bridge.move(existing.id,parent,dst[-1],existing.version)
