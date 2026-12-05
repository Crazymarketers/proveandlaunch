# SPDX-License-Identifier: Apache-2.0
"""The `transcribe` scenario: one spoken turn of the smart brief ("talk it through") in, its words out.

Same gate as `analyse` for a sound file (declared size and real type checked, virus scan first and failing closed, the
length read by ffprobe), then local speech-to-text only: no vision, no sound measurements, nothing leaves the service.
A turn is at most 2 minutes and 10 MB.
"""
from __future__ import annotations

from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field

from . import audio
from .probe import probe
from .sandbox import ToolFailed
from .scan import ScanUnavailable, default_scanner
from .sniff import MIMES, sniff
from .speech import default_transcriber

SOURCE = "media/source"
MAX_BYTES = 10 * 1024 * 1024
MAX_SECONDS = 120
MAX_TEXT = 4000


class TranscribeInputs(BaseModel):
    """What the app sends for one spoken turn."""
    kind: Literal["audio"] = "audio"
    mime: str = Field(max_length=40)
    bytes: int = Field(ge=1, le=MAX_BYTES)
    language: str | None = Field(default=None, pattern=r"^[a-z]{2}$")


def _refused(reason: str, message: str) -> dict:
    return {"status": "refused", "reason": reason, "message": message}


def run(inputs: TranscribeInputs, ctx, *, scanner=None, transcriber=None) -> dict:
    """Checks, scans and transcribes one spoken turn."""
    scanner = scanner or default_scanner()
    transcriber = transcriber or default_transcriber()
    work = Path(ctx.workdir)
    src = work / SOURCE
    ctx.report_phase("checking")
    if not src.is_file():
        return _refused("missing", "The recording didn’t arrive. Try again.")
    size = src.stat().st_size
    if size != inputs.bytes or size > MAX_BYTES:
        return _refused("size", "The recording isn’t the size it should be. Try again.")
    with src.open("rb") as f:
        found = sniff(f.read(64))
    if found is None or found != ("audio", inputs.mime) or inputs.mime not in MIMES["audio"]:
        return _refused("type", "The recording isn’t a sound file we can read.")
    ctx.report_phase("scanning")
    try:
        threat = scanner.scan(src)
    except ScanUnavailable:
        raise
    if threat:
        return _refused("virus", "This recording was flagged by our virus scan and has not been used.")
    ctx.report_phase("listening")
    try:
        p = probe(src)
        if p.duration <= 0 or not p.has_audio:
            return _refused("unreadable", "The recording couldn’t be read.")
        if p.duration > MAX_SECONDS:
            return _refused("length", "Keep each recording under 2 minutes.")
        wav = audio.extract_wav(src, work, MAX_SECONDS)
    except ToolFailed:
        return _refused("unreadable", "The recording couldn’t be read.")
    speech = transcriber.transcribe(wav, inputs.language)
    if speech is None:
        return _refused("unavailable", "Speech-to-text isn’t switched on yet. Type your answer instead.")
    text = " ".join(" ".join(s["text"].split()) for s in speech["segments"]).strip()[:MAX_TEXT]
    return {"status": "ready", "text": text, "language": speech.get("language"), "duration_seconds": round(p.duration, 2),
            "transcriber": transcriber.name}
