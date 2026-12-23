# SPDX-License-Identifier: Apache-2.0
"""What a file really is, from its first bytes. Mirrors products/prove/research/media/formats.ts (tests/test_sniff.py keeps
them in step through tests/fixtures/formats.json). The app checks first; this service checks again, then ffprobe
confirms the streams."""
from __future__ import annotations

KINDS = ("image", "video", "audio")

MIMES = {
    "image": ("image/png", "image/jpeg", "image/webp", "image/gif", "image/heic", "image/heif", "image/avif"),
    "video": ("video/mp4", "video/quicktime", "video/x-m4v", "video/webm"),
    "audio": ("audio/mpeg", "audio/wav", "audio/mp4", "audio/aac", "audio/ogg", "audio/flac", "audio/webm"),
}

LIMITS = {  # bytes, seconds (None: not timed)
    "image": (10 * 1024 * 1024, None),
    "video": (200 * 1024 * 1024, 180),
    "audio": (50 * 1024 * 1024, 300),
}

_FTYP = {
    **{b: ("image", "image/heic") for b in ("heic", "heix", "hevc", "heim")},
    **{b: ("image", "image/heif") for b in ("mif1", "msf1", "heif")},
    **{b: ("image", "image/avif") for b in ("avif", "avis")},
    **{b: ("video", "video/mp4") for b in ("isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "dash")},
    "qt  ": ("video", "video/quicktime"), "M4V ": ("video", "video/x-m4v"), "M4VH": ("video", "video/x-m4v"),
    "M4A ": ("audio", "audio/mp4"), "M4B ": ("audio", "audio/mp4"),
}


def sniff(b: bytes) -> tuple[str, str] | None:
    """(kind, mime) for an accepted type, or None. Refused types (SVG, TIFF, AVI, PDF...) are simply None here."""
    if b.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image", "image/png"
    if b.startswith(b"\xff\xd8\xff"):
        return "image", "image/jpeg"
    if b.startswith((b"GIF87a", b"GIF89a")):
        return "image", "image/gif"
    if b.startswith(b"RIFF") and len(b) >= 12:
        return {b"WEBP": ("image", "image/webp"), b"WAVE": ("audio", "audio/wav")}.get(b[8:12])
    if len(b) >= 12 and b[4:8] == b"ftyp":
        return _FTYP.get(b[8:12].decode("latin-1"))
    if b.startswith(b"\x1a\x45\xdf\xa3"):
        return ("video", "video/webm") if b"webm" in b[:64] else None
    if b.startswith(b"ID3"):
        return "audio", "audio/mpeg"
    if b.startswith(b"OggS"):
        return "audio", "audio/ogg"
    if b.startswith(b"fLaC"):
        return "audio", "audio/flac"
    if len(b) >= 2 and b[0] == 0xFF and (b[1] & 0xF6) == 0xF0:
        return "audio", "audio/aac"
    if len(b) >= 2 and b[0] == 0xFF and (b[1] & 0xE0) == 0xE0 and (b[1] & 0x06) != 0:
        return "audio", "audio/mpeg"
    return None


def matches(found: tuple[str, str] | None, kind: str, mime: str) -> bool:
    """Whether sniffed bytes fit the claimed kind and type. WebM is one container for both: a sound-only WebM
    (what browsers record) sniffs as video/webm and may be claimed as audio/webm. ffprobe checks the streams after."""
    if mime not in MIMES.get(kind, ()):
        return False
    return found == (kind, mime) or (found == ("video", "video/webm") and (kind, mime) == ("audio", "audio/webm"))
