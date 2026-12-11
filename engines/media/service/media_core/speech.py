# SPDX-License-Identifier: Apache-2.0
"""Timestamped speech to text. Faster-Whisper (MIT) runs on the CPU inside this service, so no recording leaves it
and there is no per-minute cost. The model is read from MEDIA_WHISPER_MODEL (a folder baked into the image or
mounted); it is never downloaded at run time. Without it, transcripts are reported as not available, never guessed."""
from __future__ import annotations

import math
import os
from pathlib import Path
from typing import Protocol


class Transcriber(Protocol):
    """The speech-to-text contract: a transcript, or None when there is no speech model."""
    name: str

    def transcribe(self, wav: Path, language: str | None) -> dict | None:
        """{"language", "language_confidence", "segments": [{"from", "to", "text", "confidence"}]}, or None."""


class FasterWhisper:
    """Transcribes speech with a local faster-whisper model, so audio never leaves the service."""
    name = "faster-whisper"

    def __init__(self, model_dir: str, compute_type: str = "int8"):
        self.model_dir, self.compute_type, self._model = model_dir, compute_type, None

    def transcribe(self, wav: Path, language: str | None) -> dict | None:
        if self._model is None:
            from faster_whisper import WhisperModel  # imported late: optional in test images
            self._model = WhisperModel(self.model_dir, device="cpu", compute_type=self.compute_type, local_files_only=True)
        segments, info = self._model.transcribe(str(wav), language=language, vad_filter=True, beam_size=1, condition_on_previous_text=False)
        out = [{"from": round(s.start, 2), "to": round(s.end, 2), "text": s.text.strip()[:500],
                "confidence": round(min(1.0, math.exp(s.avg_logprob)), 3)} for s in segments if s.text.strip()]
        return {"language": info.language, "language_confidence": round(info.language_probability, 3), "segments": out[:400]}


class Unavailable:
    """Used when no speech model is installed: says so instead of failing the analysis."""
    name = "none"

    def transcribe(self, wav: Path, language: str | None) -> dict | None:
        return None


def default_transcriber() -> Transcriber:
    """faster-whisper when MEDIA_WHISPER_MODEL points at a model folder, otherwise Unavailable."""
    d = os.environ.get("MEDIA_WHISPER_MODEL", "")
    return FasterWhisper(d) if d and Path(d).is_dir() else Unavailable()
