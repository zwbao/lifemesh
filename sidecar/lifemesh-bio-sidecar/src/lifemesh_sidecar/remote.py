"""File-like access to a blob through the LifeMesh loopback range proxy.

The sidecar never receives file bytes over the socket. It receives a URL and a
one-time bearer token; every read turns into an HTTP ``Range`` request that the
Node side answers by decrypting just the overlapping 4 MiB ``.lmenc`` chunks.
This module wraps that into a seekable, read-only binary file object so that
``gzip``, ``h5py`` or plain parsers can consume a 100 GB encrypted file with a
few megabytes of memory and nothing written to disk (docs/01 §4.2.2).
"""
from __future__ import annotations

import io
import http.client
import re
from typing import Optional

DEFAULT_WINDOW = 4 * 1024 * 1024
MAX_RANGE = 64 * 1024 * 1024


class RangeProxyError(RuntimeError):
    pass


class RangeFile:
    """Seekable read-only file over HTTP range requests.

    A sliding window (``window_bytes``) is cached so sequential readers (BGZF,
    gzip, CSV) cost one request per window instead of one per ``read``.
    Eviction drops the reference. Python makes no guarantee of secure erasure.
    """

    def __init__(self, url: str, token: Optional[str] = None, *, window_bytes: int = DEFAULT_WINDOW, timeout: float = 120.0):
        # The Node range proxy is the sole capability issuer. Never follow
        # redirects or inherit HTTP proxy settings when presenting the token.
        target = re.fullmatch(r"http://127\.0\.0\.1:(\d{1,5})(/blob/[A-Za-z0-9_.%~-]+/[A-Za-z0-9_.%~-]+)", url)
        if not target or not 0 < int(target[1]) <= 65535 or not token or not re.fullmatch(r"[A-Za-z0-9_-]+", token):
            raise RangeProxyError("a local blob capability is required")
        self._port, self._path = int(target[1]), target[2]
        self._token = token
        self._window = min(MAX_RANGE, max(64 * 1024, window_bytes))
        self._timeout = timeout
        self._pos = 0
        self._size: Optional[int] = None
        self._buf_start = -1
        self._buf = b""
        self._closed = False
        self._requests = 0
        self._bytes_fetched = 0

    # -- helpers ---------------------------------------------------------------
    def _headers(self) -> dict:
        return {"Authorization": f"Bearer {self._token}"} if self._token else {}

    def _request(self, start: int, end: int) -> tuple[bytes, int, int]:
        """Fetch an exact inclusive range. An empty file has only a 416 response."""
        if self._closed or start < 0 or not 0 <= end - start < MAX_RANGE:
            raise RangeProxyError("invalid range request")
        conn = http.client.HTTPConnection("127.0.0.1", self._port, timeout=self._timeout)
        try:
            conn.request("GET", self._path, headers={**self._headers(), "Range": f"bytes={start}-{end}"})
            with conn.getresponse() as resp:
                content_range = resp.getheader("Content-Range", "")
                if resp.status == 416 and content_range == "bytes */0" and start == 0 and self._size is None:
                    return b"", 0, 416
                if resp.status != 206:
                    raise RangeProxyError(f"range proxy returned HTTP {resp.status}")
                match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", content_range)
                if not match or int(match[1]) != start or int(match[2]) != end or int(match[3]) <= end:
                    raise RangeProxyError("invalid Content-Range")
                total, length = int(match[3]), end - start + 1
                if (self._size is not None and self._size != total) or resp.getheader("Content-Length") != str(length):
                    raise RangeProxyError("inconsistent range length")
                data = resp.read(length)
                if len(data) != length:
                    raise RangeProxyError("truncated range")
                self._requests += 1
                self._bytes_fetched += length
                return data, total, 206
        except (http.client.HTTPException, OSError, ValueError):
            raise RangeProxyError("local range request failed") from None
        finally:
            conn.close()

    def _head_size(self) -> int:
        data, total, status = self._request(0, 0)
        if status in (200, 206) and total >= 0:
            return total
        return len(data)

    @property
    def size(self) -> int:
        if self._size is None:
            self._size = self._head_size()
        return self._size

    def _fill(self, pos: int) -> None:
        size = self.size
        length = min(self._window, max(0, size - pos)) or 1
        data, _, _ = self._request(pos, pos + length - 1)
        if self._buf:
            self._buf = b""  # drop the previous window; Python releases the memory
        self._buf = data
        self._buf_start = pos

    # -- file protocol -----------------------------------------------------------
    def readable(self) -> bool:
        return True

    def writable(self) -> bool:
        return False

    def seekable(self) -> bool:
        return True

    def close(self) -> None:
        self._buf = b""
        self._buf_start = -1
        self._token = None
        self._closed = True

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    @property
    def closed(self) -> bool:
        return self._closed

    def tell(self) -> int:
        return self._pos

    def seek(self, offset: int, whence: int = 0) -> int:
        if self._closed:
            raise ValueError("I/O operation on closed file")
        size = self.size
        if whence == 0:
            new = offset
        elif whence == 1:
            new = self._pos + offset
        elif whence == 2:
            new = size + offset
        else:
            raise ValueError("invalid whence")
        if new < 0:
            raise ValueError("negative seek position")
        self._pos = new
        return new

    def read(self, n: int = -1) -> bytes:
        if self._closed:
            raise ValueError("I/O operation on closed file")
        size = self.size
        if self._pos >= size:
            return b""
        if n is None or n < 0:
            n = size - self._pos
        n = min(n, size - self._pos, MAX_RANGE)
        out = bytearray()
        while n > 0:
            if not (self._buf_start <= self._pos < self._buf_start + len(self._buf)):
                self._fill(self._pos)
                if not self._buf:
                    break
            offset = self._pos - self._buf_start
            take = min(n, len(self._buf) - offset)
            out += self._buf[offset : offset + take]
            self._pos += take
            n -= take
        return bytes(out)

    def readinto(self, b) -> int:  # pragma: no cover - used by io bridges
        data = self.read(len(b))
        b[: len(data)] = data
        return len(data)

    def readline(self, limit: int = -1) -> bytes:
        # Only used by small text formats; large formats go through BgzfReader/gzip.
        out = bytearray()
        while limit < 0 or len(out) < limit:
            chunk = self.read(64 * 1024)
            if not chunk:
                break
            idx = chunk.find(b"\n")
            if idx >= 0:
                out += chunk[: idx + 1]
                self.seek(-len(chunk) + idx + 1, 1)
                break
            out += chunk
        return bytes(out)

    # -- diagnostics -------------------------------------------------------------
    @property
    def stats(self) -> dict:
        return {"requests": self._requests, "bytes_fetched": self._bytes_fetched, "size": self._size}


    def read_all(self, max_bytes: int = 256 * 1024 * 1024) -> bytes:
        """Read a whole (small) blob into memory; refuses files above ``max_bytes``."""
        if self.size > max_bytes:
            raise RangeProxyError(f"blob is {self.size} bytes, above the {max_bytes}-byte in-memory limit")
        self.seek(0)
        # read() limits a *single* call, not the permitted document length.
        out = io.BytesIO()
        while self.tell() < self.size:
            part = self.read(min(MAX_RANGE, self.size - self.tell()))
            if not part:
                raise RangeProxyError("unexpected end of blob while reading the document")
            out.write(part)
        return out.getvalue()


def fetch_all(url: str, token: Optional[str], max_bytes: int = 256 * 1024 * 1024) -> bytes:
    """Read a whole (small) blob into memory; refuses files above ``max_bytes``."""
    with RangeFile(url, token) as rf:
        return rf.read_all(max_bytes)
