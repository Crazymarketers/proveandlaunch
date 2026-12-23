# SPDX-License-Identifier: Apache-2.0
"""Runs the decoders (ffmpeg, ffprobe) as safely as a container allows.

- No shell: an argument list, never a string.
- Local files only: every call gets `-protocol_whitelist file,pipe`, so a crafted playlist or subtitle can't make
  ffmpeg open a web address or another protocol (the classic HLS/concat SSRF and file-read tricks).
- Limits on the child process: address space, CPU seconds, size of any file it writes, open files, no core dumps,
  and a wall-clock timeout after which it is killed.
- A clean environment (no secrets, no proxy variables) and the run's own work folder as its working directory.
The container adds the rest: read-only root, non-root user, all capabilities dropped, no-new-privileges.
"""
from __future__ import annotations

import resource
import subprocess
from dataclasses import dataclass
from pathlib import Path

WHITELIST = ["-protocol_whitelist", "file,pipe"]


@dataclass(frozen=True)
class Limits:
    """Memory, CPU and disk limits for the tools that decode untrusted files, so a hostile file can't exhaust the service."""
    memory_bytes: int = 1536 * 1024 * 1024
    cpu_seconds: int = 300
    write_bytes: int = 512 * 1024 * 1024
    wall_seconds: float = 240.0


class ToolFailed(Exception):
    """A decoder refused the file, crashed, or ran out of time or memory. The message is safe to show."""


class ToolTimedOut(ToolFailed):
    """It ran out of time. Kept apart so a caller that tries again another way doesn't wait that long several times."""


def _limit(limits: Limits):
    def apply() -> None:
        resource.setrlimit(resource.RLIMIT_AS, (limits.memory_bytes, limits.memory_bytes))
        resource.setrlimit(resource.RLIMIT_CPU, (limits.cpu_seconds, limits.cpu_seconds))
        resource.setrlimit(resource.RLIMIT_FSIZE, (limits.write_bytes, limits.write_bytes))
        resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    return apply


def run_tool(tool: str, args: list[str], cwd: Path, limits: Limits = Limits()) -> subprocess.CompletedProcess:
    """Runs ffmpeg or ffprobe with the whitelist and limits. Raises ToolFailed on a non-zero exit or a timeout."""
    if tool not in ("ffmpeg", "ffprobe"):
        raise ValueError("only ffmpeg and ffprobe run in the sandbox")
    argv = [tool, "-hide_banner", "-nostdin", *WHITELIST, *args] if tool == "ffmpeg" else [tool, "-hide_banner", *WHITELIST, *args]
    try:
        p = subprocess.run(argv, cwd=cwd, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, stdin=subprocess.DEVNULL,
                           capture_output=True, timeout=limits.wall_seconds, preexec_fn=_limit(limits), check=False)
    except subprocess.TimeoutExpired:
        raise ToolTimedOut("The file took too long to read.") from None
    if p.returncode != 0:
        raise ToolFailed("The file couldn’t be read. It may be damaged or use an unsupported codec.")
    return p
