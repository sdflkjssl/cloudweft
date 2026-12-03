"""One local cache-state projection for the filesystem and desktop integration."""
from __future__ import annotations

def local_state(row, file):
    if row["conflict"]:
        return "conflict"
    if row["dirty"]:
        return "modified" if file.is_file() else "conflict"
    if row["cached"] and file.is_file() and file.stat().st_size == row["size"]:
        return "pinned" if row["pinned"] else "cached"
    return "online-only"
