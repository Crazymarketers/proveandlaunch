# SPDX-License-Identifier: Apache-2.0
"""Frames where they matter: the hook, every scene cut, the end (CTA), then evenly in long gaps. And the storyboard:
the chosen frames tiled into one image with their timestamps printed on, so a persona looks at a whole video for the
price of one image (standard mode)."""
from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

from .sandbox import ToolFailed, ToolTimedOut, run_tool

HOOK = (0.0, 1.0, 2.0, 3.0)
MIN_GAP = 0.4
MAX_FRAMES = {"standard": 12, "deep": 24}
# Sound often runs on after the last picture, and ffmpeg then gives no frame (version 6, silently) or
# an error (version 7, in the image): either way, look a little earlier.
EARLIER = (0.0, 0.5, 2.0, 5.0)
STORYBOARD_FRAMES = 12  # every frame standard mode picks, so the end of the ad (the call to action) is always on it
_PTS = re.compile(rb"pts_time:\s*([0-9.]+)")


@dataclass(frozen=True)
class Pick:
    """One frame chosen from a video, with why (the hook, a cut, the end)."""
    t: float
    why: str  # hook | cut | end | fill | frame (animated image)


def scene_cuts(path: Path, threshold: float = 0.3) -> list[float]:
    """Times (seconds) where the picture changes a lot. Decodes the whole video once."""
    p = run_tool("ffmpeg", ["-i", path.name, "-an", "-sn", "-vf", f"select='gt(scene,{threshold})',showinfo", "-f", "null", "-"], cwd=path.parent)
    return sorted({round(float(m), 3) for m in _PTS.findall(p.stderr)})


def fmt(t: float) -> str:
    """0:03, 1:05 — how times are shown everywhere."""
    s = int(t)
    return f"{s // 60}:{s % 60:02d}"


def choose(duration: float, cuts: list[float], quality: str = "standard") -> list[Pick]:
    """Which moments to look at. Short, fast-cut ads get relatively more frames because every cut is kept first."""
    cap = MAX_FRAMES[quality]
    end = max(0.0, duration - 0.25)
    want: list[Pick] = [Pick(t, "hook") for t in HOOK if t < duration]
    want += [Pick(min(end, round(c + 0.1, 3)), "cut") for c in cuts if 0 < c < duration]
    want += [Pick(round(end, 3), "end")]
    late = Pick(round(max(0.0, duration - 2.0), 3), "end")  # the CTA build-up: wanted, but a cut near it wins
    picks: list[Pick] = []
    for p in sorted(want, key=lambda p: ("hook", "end", "cut").index(p.why)) + [late]:
        if all(abs(p.t - q.t) >= MIN_GAP for q in picks):
            picks.append(p)
    picks = sorted(picks, key=lambda p: p.t)
    if len(picks) > cap:  # keep hook and end, thin the cuts evenly
        fixed = [p for p in picks if p.why != "cut"]
        cutp = [p for p in picks if p.why == "cut"]
        room = max(0, cap - len(fixed))
        step = len(cutp) / room if room else 0
        picks = sorted(fixed[:cap] + [cutp[int(i * step)] for i in range(room)], key=lambda p: p.t)
    # Fill gaps longer than 3 s while there is room.
    while len(picks) < cap:
        gaps = [(b.t - a.t, a.t, b.t) for a, b in zip(picks, picks[1:])]
        if not gaps:
            break
        g, a, b = max(gaps)
        if g <= 3.0:
            break
        picks = sorted(picks + [Pick(round((a + b) / 2, 3), "fill")], key=lambda p: p.t)
    return picks


def extract(path: Path, picks: list[Pick], out: Path, width: int = 768) -> list[Path]:
    """One JPEG per pick (no metadata), at most `width` wide."""
    out.mkdir(parents=True, exist_ok=True)
    files = []
    for i, p in enumerate(picks):
        f = out / f"frame_{i:02d}.jpg"
        for back in EARLIER:
            try:
                run_tool("ffmpeg", ["-ss", f"{max(0.0, p.t - back):.3f}", "-i", str(path), "-frames:v", "1", "-an", "-sn", "-map_metadata", "-1",
                                    "-vf", f"scale='min({width},iw)':-2", "-q:v", "4", "-y", str(f)], cwd=out)
            except ToolTimedOut:
                raise
            except ToolFailed:
                f.unlink(missing_ok=True)  # never keep half a picture
            if f.is_file():
                break
        if not f.is_file():
            raise ToolFailed("The file couldn’t be read. It may be damaged or use an unsupported codec.")
        files.append(f)
    return files


def on_storyboard(n: int) -> list[int]:
    """Which of n frames go on the storyboard: all of them, or an even spread that keeps the first and the last."""
    if n <= STORYBOARD_FRAMES:
        return list(range(n))
    return [round(i * (n - 1) / (STORYBOARD_FRAMES - 1)) for i in range(STORYBOARD_FRAMES)]


def storyboard(frames: list[Path], times: list[float], out: Path, cols: int = 3, cell: int = 320) -> Path:
    """Up to STORYBOARD_FRAMES frames tiled left to right, top to bottom, each with its timestamp printed in the corner."""
    frames, times = frames[:STORYBOARD_FRAMES], times[:STORYBOARD_FRAMES]
    imgs = [Image.open(f).convert("RGB") for f in frames]
    ratio = max((im.height / im.width for im in imgs), default=0.5625)
    ch = int(cell * ratio)
    rows = (len(imgs) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * cell, max(1, rows) * ch), (17, 17, 17))
    draw = ImageDraw.Draw(sheet)
    try:
        font = ImageFont.load_default(size=22)
    except TypeError:
        font = ImageFont.load_default()
    for i, (im, t) in enumerate(zip(imgs, times)):
        x, y = (i % cols) * cell, (i // cols) * ch
        im.thumbnail((cell, ch))
        sheet.paste(im, (x + (cell - im.width) // 2, y + (ch - im.height) // 2))
        label = fmt(t)
        draw.rectangle([x + 4, y + 4, x + 70, y + 32], fill=(17, 17, 17))
        draw.text((x + 8, y + 6), label, fill=(213, 245, 0), font=font)
    sheet.save(out, "JPEG", quality=80)
    return out
