"""Path-oriented binding built on the same identity/version-aware Bridge client."""
from __future__ import annotations
from pathlib import Path
from urllib.error import HTTPError
from .journal import file_digest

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
        return self.bridge.path_url("/".join((*self.root,*segments(relative))))

    def entries(self, relative=""):
        return self.bridge.entries_path("/".join((*self.root,*segments(relative))))

    def page(self,relative="",*,page=1,size=48,refresh=False):
        return self.bridge.page_path("/".join((*self.root,*segments(relative))),page=page,size=size,refresh=refresh)

    def direct(self,relative):
        return self.bridge.direct_path("/".join((*self.root,*segments(relative))))

    def open(self,relative,*,offset=None,length=None,range_header=None):
        return self.bridge.open_path("/".join((*self.root,*segments(relative))),offset=offset,length=length,range_header=range_header)

    def _child(self,parent,name):
        try:
            return self.bridge.child(parent,name)
        except HTTPError as error:
            if error.code==404:
                error.close()
                return None
            raise

    def _stat_parts(self,parts):
        try:
            return self.bridge.stat_path("/".join(parts))
        except HTTPError as error:
            if error.code==404:
                error.close()
                return None
            raise

    def _directory(self,parts,create=False):
        if not parts:return ""
        entry=self._stat_parts(parts)
        if entry is None:
            if not create:return None
            parent=self._directory(parts[:-1],create=True)
            try:
                entry=self.bridge.create(parent,parts[-1],True)
            except HTTPError as error:
                if error.code not in (405,409,412):raise
                entry=self._child(parent,parts[-1])
                if entry is None:raise
                error.close()
        if not entry.directory:raise NotADirectoryError("/".join(parts))
        return entry.id

    def stat(self,relative):
        return self._stat_parts((*self.root,*segments(relative)))

    def ensure_directory(self,relative=""):
        return self._directory((*self.root,*segments(relative)),create=True)

    def _verified(self,entry,source):
        if entry.size!=source.stat().st_size:return False
        if entry.size and self.bridge.content_digest(entry.id)!=file_digest(source):return False
        return self.bridge.stat(entry.id).version==entry.version

    def put(self,source: Path,relative,*,base_version=None,replace_observed=False,verify_content=False):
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
            if verify_content and replace_observed and base_version is None and old.size==source.stat().st_size:
                # Reconcile an ambiguous prior upload before sending another copy.
                if self._verified(old,source):
                    return old
            updated=self.bridge.upload(old.id,source,old.version if replace_observed and base_version is None else base_version)
        if updated.size!=source.stat().st_size:
            raise OSError("Remote content size does not match submitted revision")
        if verify_content:
            if not self._verified(updated,source):
                raise OSError("Remote content could not be verified")
        return updated

    def move(self,source,destination):
        src=segments(source);dst=segments(destination)
        if not src or not dst or src==dst or dst[:len(src)]==src:
            raise ValueError("Invalid move")
        existing=self.stat(source)
        if existing is None:raise FileNotFoundError(source)
        parent=self.ensure_directory("/".join(dst[:-1]))
        return self.bridge.move(existing.id,parent,dst[-1],existing.version)
