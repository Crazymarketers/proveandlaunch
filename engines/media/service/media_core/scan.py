# SPDX-License-Identifier: Apache-2.0
"""Virus scan before any decoder touches a file: ClamAV's clamd (a separate container on an internal network),
spoken to over its INSTREAM protocol. Fails closed: if scanning is required and clamd can't be reached, the file is
not analysed."""
from __future__ import annotations

import os
import socket
import struct
from pathlib import Path
from typing import Protocol

CHUNK = 64 * 1024


class ScanUnavailable(Exception):
    """The scanner couldn't be reached or answered strangely. The file is not analysed."""


class Scanner(Protocol):
    """The virus scanner contract: returns a finding, or None when the file is clean."""
    name: str

    def scan(self, path: Path) -> str | None:
        """None when clean, or the name of what was found."""


class Clamd:
    """Scans files with ClamAV over its network socket."""
    name = "clamav"

    def __init__(self, host: str, port: int, timeout: float = 120.0):
        self.host, self.port, self.timeout = host, port, timeout

    def scan(self, path: Path) -> str | None:
        try:
            with socket.create_connection((self.host, self.port), timeout=self.timeout) as s, path.open("rb") as f:
                s.sendall(b"zINSTREAM\0")
                while chunk := f.read(CHUNK):
                    s.sendall(struct.pack("!L", len(chunk)) + chunk)
                s.sendall(struct.pack("!L", 0))
                reply = b""
                while not reply.endswith(b"\0") and len(reply) < 4096:
                    part = s.recv(4096)
                    if not part:
                        break
                    reply += part
        except OSError as e:
            raise ScanUnavailable(f"virus scanner unreachable: {type(e).__name__}") from None
        text = reply.rstrip(b"\0").decode("utf-8", "replace")
        if text.endswith("OK"):
            return None
        if text.endswith("FOUND"):
            return text.split(":", 1)[-1].removesuffix("FOUND").strip()[:120] or "unknown"
        raise ScanUnavailable("virus scanner gave an unexpected answer")


class Off:
    """Only when MEDIA_SCAN=off (local tests). /health reports it."""
    name = "off"

    def scan(self, path: Path) -> str | None:
        return None


def default_scanner() -> Scanner:
    """ClamAV unless MEDIA_SCAN=off (local testing only; health checks then report it)."""
    if os.environ.get("MEDIA_SCAN", "required") == "off":
        return Off()
    host, _, port = os.environ.get("MEDIA_CLAMD", "clamav:3310").partition(":")
    return Clamd(host, int(port or 3310))
