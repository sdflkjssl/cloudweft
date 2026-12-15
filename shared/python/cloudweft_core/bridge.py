"""Shared CloudWeft Bridge protocol adapter (no direct cloud-driver calls)."""
from __future__ import annotations
import base64
import email.utils
import hashlib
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
    def __init__(self, provider, password, base=BASE, *, timeout=180):
        self.base = base.rstrip("/")
        self.timeout = timeout
        self.provider = provider
        self.auth = "Basic " + base64.b64encode(("admin:" + password).encode()).decode()

    def url(self, item="", name=None):
        parts = [self.provider]
        if item:
            parts += [".id", item]
        if name is not None:
            parts.append(name)
        return self.base + "/dav/" + "/".join(quote(p, safe="") for p in parts)

    def path_url(self, relative=""):
        from .paths import segments
        parts=segments(relative)
        if parts and parts[0]==".id":raise ValueError("Reserved protocol locator")
        return self.url()+("/"+"/".join(quote(part,safe="") for part in parts) if parts else "")

    def stat_path(self, relative=""):
        from .paths import segments
        parts=segments(relative)
        with self.request("PROPFIND",self.path_url(relative),headers={"Depth":"0"}) as response:
            rows=self.parse_entries(response.read())
        if len(rows)!=1 or (parts and (not rows[0].id or rows[0].name!=parts[-1])) or (not parts and rows[0].id):
            raise OSError("Bridge returned an unexpected path identity")
        return rows[0]

    def entries_path(self, relative=""):
        """Read a directory through one depth-one request, without FUSE traversal."""
        from .paths import segments
        parts=segments(relative)
        with self.request("PROPFIND", self.path_url(relative), headers={"Depth":"1"}) as response:
            rows=self.parse_entries(response.read())
        if not rows or not rows[0].directory or (parts and (not rows[0].id or rows[0].name!=parts[-1])) or (not parts and rows[0].id):
            raise OSError("Bridge returned an unexpected directory identity")
        parent=rows[0].id
        children=[entry for entry in rows[1:] if entry.id!=parent]
        if any(not entry.id or entry.parent!=parent or not entry.name or "/" in entry.name or "\\" in entry.name for entry in children):
            raise OSError("Bridge returned an unexpected child identity")
        return children

    def page_path(self, relative="", *, page=1, size=48, refresh=False):
        """Native bounded page; does not materialize the entire DAV directory."""
        from urllib.parse import urlencode
        if type(page) is not int or page<1 or type(size) is not int or not 1<=size<=100:
            raise ValueError("Invalid directory page")
        query=urlencode({"cloudweft_page":page,"size":size,"refresh":int(refresh)})
        with self.request("GET",self.path_url(relative)+"?"+query) as response:
            data=json.load(response)
        if not isinstance(data.get("items"),list) or not isinstance(data.get("total"),int):
            raise OSError("Invalid native directory page")
        return data

    def direct_path(self, relative):
        """Return a verified header-free, file-scoped download URL or None."""
        from urllib.parse import urlsplit
        with self.request("GET", self.path_url(relative)+"?cloudweft_direct=1") as response:
            url=json.load(response).get("url")
        if not url:
            return None
        parsed=urlsplit(url)
        if parsed.scheme!="https" or not parsed.hostname or parsed.username or parsed.password:
            raise OSError("Invalid direct file link")
        return url

    def open_path(self, relative, *, offset=None, length=None, range_header=None):
        """Read through the shared native file route without parent enumeration."""
        import re
        headers={}
        if range_header is not None:
            if offset is not None or not re.fullmatch(r"bytes=(?:\d+-\d*|-\d+)",range_header):
                raise ValueError("Invalid byte range")
            headers["Range"]=range_header
        if offset is not None:
            if type(offset) is not int or offset<0 or (length is not None and (type(length) is not int or length<1)):
                raise ValueError("Invalid byte range")
            headers["Range"]=f"bytes={offset}-{offset+length-1 if length is not None else ''}"
        return self.request("GET",self.path_url(relative)+"?cloudweft_read=1",headers=headers)

    def content_digest(self,item):
        digest=hashlib.sha256()
        with self.request("GET",self.url(item)) as response:
            for block in iter(lambda:response.read(1024*1024),b""):
                digest.update(block)
        return digest.hexdigest()

    def request(self, method, url, *, headers=None, body=None):
        return urlopen(Request(url, method=method, data=body,
                               headers={"Authorization": self.auth, **(headers or {})}), timeout=self.timeout)

    def storages(self):
        with self.request("GET", self.base + "/control/storages") as response:
            return json.load(response)["providers"]

    def entries(self, item="", depth=1):
        with self.request("PROPFIND", self.url(item), headers={"Depth": str(depth)}) as response:
            rows = self.parse_entries(response.read())
        return [entry for entry in rows if depth == 0 or entry.id != item]

    @staticmethod
    def parse_entries(data):
        xml = ET.fromstring(data)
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

    def upload_new(self, parent, name, source: Path):
        with source.open("rb") as file, self.request("PUT", self.url(parent, name),
                headers={"If-None-Match": "*", "Content-Type": "application/octet-stream",
                         "Content-Length": str(source.stat().st_size)}, body=file):
            pass
        return self.child(parent, name)

    def child(self, parent, name):
        # Confirm the actual remote identity using Depth:0, avoiding a stale parent listing.
        with self.request("PROPFIND", self.url(parent, name), headers={"Depth": "0"}) as response:
            rows = self.parse_entries(response.read())
        if len(rows) != 1 or not rows[0].id or rows[0].name != name:
            raise OSError("Bridge did not confirm the new item")
        return rows[0]

    def create(self, parent, name, directory):
        if not directory:
            raise ValueError("Files are created from their real local content")
        with self.request("MKCOL", self.url(parent, name), headers={"If-None-Match": "*"}):
            pass
        return self.child(parent, name)

    def remove(self, item, version):
        with self.request("DELETE", self.url(item),
                          headers={"X-CloudWeft-Base-Version": version}):
            pass

    def move(self, item, parent, name, version):
        with self.request("MOVE", self.url(item),
                          headers={"Destination": self.url(parent, name), "Overwrite": "F",
                                   "X-CloudWeft-Base-Version": version}):
            pass
        updated=self.child(parent,name)
        if updated.id!=item:raise OSError("Bridge changed identity during move")
        return updated
