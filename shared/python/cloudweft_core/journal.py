"""Durable immutable-revision journal with consumer-supplied path and lock adapters."""
from __future__ import annotations
import hashlib
import json
import subprocess
import tempfile
import time
from pathlib import Path
from contextlib import contextmanager

def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def key(path: str) -> str:
    return digest(path.encode("utf-8"))+".json"


def file_digest(target: Path, destination: Path | None = None) -> str:
    """Hash or snapshot a large document without loading it into memory."""
    import os
    from contextlib import ExitStack
    result=hashlib.sha256()
    with ExitStack() as stack:
        source=stack.enter_context(target.open("rb"))
        output=stack.enter_context(destination.open("xb")) if destination is not None else None
        for block in iter(lambda: source.read(1024*1024),b""):
            result.update(block)
            if output is not None:output.write(block)
        if output is not None:
            output.flush()
            os.fsync(output.fileno())
    return result.hexdigest()


@contextmanager
def publisher_lock(queue: Path, *, blocking=False):
    import fcntl
    queue.mkdir(parents=True,exist_ok=True)
    with (queue/".sync.lock").open("a+b") as lock:
        try:fcntl.flock(lock,fcntl.LOCK_EX|(0 if blocking else fcntl.LOCK_NB))
        except BlockingIOError:yield False
        else:yield True

class RevisionJournal:
    def __init__(self, *, relative_path, resolve_path, atomic_write, document_lock):
        self.relative_path=relative_path
        self.resolve_path=resolve_path
        self.atomic_write=atomic_write
        self.document_lock=document_lock

    def relative(self,root: Path,target: Path) -> str:
        path=target.resolve(strict=False).relative_to(root.resolve(strict=False)).as_posix()
        return self.relative_path(path)

    def pending(self,root: Path,queue: Path,target: Path) -> bool:
        return (queue/key(self.relative(root,target))).is_file()

    def _mark(self,queue: Path, path: str, checksum: str):
        self.atomic_write(queue/key(path),json.dumps({"path":path,"sha256":checksum},ensure_ascii=False).encode("utf-8"))

    def enqueue_existing(self,root: Path,queue: Path,target: Path) -> None:
        """Register already-durable binary or text content under the same protocol."""
        path=self.relative(root,target)
        target=self.resolve_path(root,path)
        with self.document_lock(target):
            self._mark(queue,path,file_digest(target))

    def save(self,root: Path,queue: Path,target: Path,data: bytes) -> dict:
        path=self.relative(root,target)
        # The calling editor holds the conditional document lock.
        self.atomic_write(target,data)
        self._mark(queue,path,digest(data))
        return {"state":"pending"}

    def remap_pending(self,root: Path,queue: Path,src: str,dst: str | None):
        """Register the replacement revision before retiring an obsolete locator."""
        for marker in queue.glob("*.json"):
            try:
                state=json.loads(marker.read_text("utf-8"))
                old=self.relative_path(state["path"])
                if old!=src and not old.startswith(src+"/"):continue
                if dst is not None:
                    new=self.relative_path(dst+old[len(src):])
                    target=self.resolve_path(root,new)
                    if not target.is_file():continue
                    self.enqueue_existing(root,queue,target)
                if marker.is_file() and json.loads(marker.read_text("utf-8"))==state:
                    marker.unlink()
            except (OSError,ValueError,KeyError,TypeError):
                continue

    def queued_paths(self,queue: Path) -> list[str]:
        return [self.relative_path(json.loads(marker.read_text("utf-8"))["path"])
                for marker in sorted(queue.glob("*.json"))]

    def drain_pending(self,root: Path,queue: Path,upload,*,stop_on_invalid=False,pass_budget=70):
        """One immutable revision protocol for all document transport adapters.

        The caller holds the publisher lock for its queue. A newer enqueue never
        loses its marker to an older successful transfer. Failures preserve work.
        """
        completed=errors=0
        started=time.monotonic()
        for marker in sorted(queue.glob("*.json")):
            if time.monotonic()-started>=pass_budget:
                break
            try:
                if not marker.is_file():continue
                state=json.loads(marker.read_text("utf-8"))
                rel=self.relative_path(state["path"])
                target=self.resolve_path(root,rel)
                if marker.name!=key(rel) or not target.is_file():
                    raise ValueError("Invalid queued document")
                with tempfile.TemporaryDirectory(prefix=".upload-",dir=queue) as tmp:
                    snapshot=Path(tmp)/target.name
                    with self.document_lock(target):
                        if not marker.is_file() or json.loads(marker.read_text("utf-8"))!=state:
                            continue
                        if file_digest(target,snapshot)!=state["sha256"]:
                            # A writer changed the content without updating the marker.
                            # Keep the actual durable revision pending.
                            self._mark(queue,rel,file_digest(target))
                            continue
                    upload(snapshot,rel)
                    with self.document_lock(target):
                        if marker.is_file() and json.loads(marker.read_text("utf-8"))==state:
                            if target.is_file() and file_digest(target)==state["sha256"]:
                                marker.unlink()
                            elif target.is_file():
                                self._mark(queue,rel,file_digest(target))
                    completed+=1
            except (OSError,ValueError,KeyError,TypeError,subprocess.TimeoutExpired) as exc:
                errors+=1
                print("Revision sync pending:",marker.name,type(exc).__name__,str(exc)[:180],flush=True)
                # Distinct paths are independent; a transport timeout cannot
                # prevent subsequent durable revisions from being published.
                # Preserve the failed marker and bound each service pass.
                if stop_on_invalid and isinstance(exc,(ValueError,KeyError,TypeError)):
                    break
        return {"synced":completed,"still_pending":len(list(queue.glob("*.json"))),"errors":errors}
