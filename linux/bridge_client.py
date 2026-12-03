"""Shared CloudWeft Bridge protocol adapter (no direct cloud-driver calls)."""
from __future__ import annotations
import base64
import email.utils
import json
import os
import shutil
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit
from urllib.request import Request, urlopen
from xml.etree import ElementTree as ET

BASE = os.environ.get("CLOUDWEFT_BRIDGE_URL", "http://127.0.0.1:8081").rstrip("/")
DAV = "{DAV:}"

@dataclass(frozen=True)
class Entry:
    id: str
    parent: str
    name: str
    directory: bool
    size: int
    modified: int
    version: str

class Bridge:
    def __init__(self, provider, password, base=BASE):
        self.base = base.rstrip("/")
        self.provider = provider
        self.auth = "Basic " + base64.b64encode(("admin:" + password).encode()).decode()

    def url(self, item="", name=None):
        parts = [self.provider]
        if item:
            parts += [".id", item]
        if name is not None:
            parts.append(name)
        return self.base + "/dav/" + "/".join(quote(p, safe="") for p in parts)

    def request(self, method, url, *, headers=None, body=None):
        return urlopen(Request(url, method=method, data=body,
                               headers={"Authorization": self.auth, **(headers or {})}), timeout=180)

    def storages(self):
        with self.request("GET", self.base + "/control/storages") as response:
            return json.load(response)["providers"]

    def entries(self, item="", depth=1):
        with self.request("PROPFIND", self.url(item), headers={"Depth": str(depth)}) as response:
            xml = ET.fromstring(response.read())
        result = []
        for row in xml.findall(DAV + "response"):
            prop = row.find(DAV + "propstat/" + DAV + "prop")
            if prop is None:
                continue
            val = lambda k: prop.findtext(DAV + k) or ""
            href = row.findtext(DAV + "href") or ""
            name = unquote(urlsplit(href).path.rstrip("/").rsplit("/", 1)[-1])
            stamp = val("getlastmodified")
            modified = int(email.utils.parsedate_to_datetime(stamp).timestamp()) if stamp else 0
            entry = Entry(val("fileid"), val("parentid"), name,
                          prop.find(DAV + "resourcetype/" + DAV + "collection") is not None,
                          int(val("getcontentlength") or 0), modified, val("getetag"))
            if depth == 0 or entry.id != item:
                result.append(entry)
        return result

    def stat(self, item):
        rows = self.entries(item, 0)
        if len(rows) != 1 or rows[0].id != item:
            raise OSError("Bridge returned an unexpected item identity")
        return rows[0]

    def download(self, item, target: Path):
        with self.request("GET", self.url(item)) as response, target.open("wb") as out:
            shutil.copyfileobj(response, out, 1024 * 1024)
            out.flush()
            os.fsync(out.fileno())

    def read(self, item, offset, size):
        if not size:
            return b""
        with self.request("GET", self.url(item), headers={"Range": f"bytes={offset}-{offset+size-1}"}) as response:
            if response.status == 200 and offset:
                raise OSError("Bridge did not honor range request")
            if response.status == 206 and not response.headers.get("Content-Range","").startswith(f"bytes {offset}-"):
                raise OSError("Bridge returned unexpected range")
            return response.read(size)

    def upload(self, item, source: Path, version):
        if not version:
            raise ValueError("Refusing overwrite without an observed remote version")
        with source.open("rb") as file, self.request("PUT", self.url(item),
                headers={"Content-Type": "application/octet-stream", "Content-Length": str(source.stat().st_size),
                         "X-CloudWeft-Base-Version": version}, body=file):
            pass
        return self.stat(item)

    def create(self, parent, name, directory):
        method = "MKCOL" if directory else "PUT"
        with self.request(method, self.url(parent, name), headers={"If-None-Match": "*"},
                          body=None if directory else b""):
            pass
        return next(e for e in self.entries(parent) if e.name == name)

    def remove(self, item, version):
        with self.request("DELETE", self.url(item),
                          headers={"X-CloudWeft-Base-Version": version}):
            pass

    def move(self, item, parent, name, version):
        with self.request("MOVE", self.url(item),
                          headers={"Destination": self.url(parent, name), "Overwrite": "F",
                                   "X-CloudWeft-Base-Version": version}):
            pass
        return next(e for e in self.entries(parent) if e.id == item)
