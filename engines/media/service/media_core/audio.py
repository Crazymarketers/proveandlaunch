# SPDX-License-Identifier: Apache-2.0
"""Sound measurements we can stand behind: loudness (EBU R128), true peak, clipped samples, silences. Nothing about
tone, mood or music is claimed here; that would need a model that actually listens (deep mode, later)."""
from __future__ import annotations

import array
import re
import wave
from dataclasses import dataclass, field
from pathlib import Path

from .sandbox import run_tool

RATE = 16000
CLIP = 32700  # of 32767


@dataclass
class Sound:
    """What was measured about a sound track: length, loudness and silences."""
    seconds: float
    loudness_lufs: float | None
    loudness_range_lu: float | None
    true_peak_dbfs: float | None
    clipped_share: float
    silences: list[tuple[float, float]] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {"seconds": self.seconds, "loudness_lufs": self.loudness_lufs, "loudness_range_lu": self.loudness_range_lu,
                "true_peak_dbfs": self.true_peak_dbfs, "clipped_share": self.clipped_share,
                "silences": [{"from": a, "to": b} for a, b in self.silences]}


def extract_wav(path: Path, out: Path, max_seconds: float) -> Path:
    """Mono 16 kHz PCM, the first audio track only, cut at the length limit."""
    f = out / "sound.wav"
    run_tool("ffmpeg", ["-i", str(path), "-map", "0:a:0", "-vn", "-sn", "-ac", "1", "-ar", str(RATE), "-t", f"{max_seconds:.0f}",
                        "-c:a", "pcm_s16le", "-map_metadata", "-1", "-y", str(f)], cwd=out)
    return f


def _num(pattern: str, text: str) -> float | None:
    m = re.findall(pattern, text)
    try:
        v = float(m[-1]) if m else None
    except ValueError:
        return None
    return None if v is None or v != v or v in (float("inf"), float("-inf")) or v < -200 else round(v, 1)


def measure(wav: Path) -> Sound:
    """Measures loudness and silences with ffmpeg, so results can say whether an ad is too quiet or has dead air."""
    p = run_tool("ffmpeg", ["-i", wav.name, "-af", "ebur128=peak=true,silencedetect=n=-45dB:d=0.4", "-f", "null", "-"], cwd=wav.parent)
    err = p.stderr.decode("utf-8", "replace")
    summary = err[err.rfind("Summary:"):] if "Summary:" in err else ""
    starts = [float(x) for x in re.findall(r"silence_start:\s*(-?[0-9.]+)", err)]
    ends = [float(x) for x in re.findall(r"silence_end:\s*([0-9.]+)", err)]
    with wave.open(str(wav)) as w:
        frames = w.getnframes()
        samples = array.array("h", w.readframes(frames))
    seconds = round(frames / RATE, 3)
    silences = [(round(max(0.0, a), 2), round(ends[i] if i < len(ends) else seconds, 2)) for i, a in enumerate(starts)]
    clipped = sum(1 for s in samples if s >= CLIP or s <= -CLIP)
    return Sound(seconds=seconds, loudness_lufs=_num(r"I:\s*(-?[0-9.]+|-inf) LUFS", summary),
                 loudness_range_lu=_num(r"LRA:\s*(-?[0-9.]+) LU", summary), true_peak_dbfs=_num(r"Peak:\s*(-?[0-9.]+|-inf) dBFS", summary),
                 clipped_share=round(clipped / max(1, len(samples)), 5), silences=silences)
