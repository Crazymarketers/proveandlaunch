# SPDX-License-Identifier: Apache-2.0
"""Fixtures with known details, made with ffmpeg and Pillow at test time (nothing binary is committed):
- ad.mp4: 8 s, 640x360. Red 0–3 s, blue 3–6 s, green 6–8 s (scene cuts at 3 and 6). A 440 Hz tone 0–5 s, silence 5–8 s.
- mute.mp4: 4 s picture, no sound. long.mp4: 181 s (over the 3-minute limit).
- tone.mp3: 4 s tone. clipped.wav: 2 s tone driven into clipping.
- rotated.jpg: 200x100 with EXIF orientation 6 (shown 100x200) and a GPS tag. anim.gif: 3 frames, 200 ms each.
- bomb.png: 9000x9000 one-bit image (81 MP, over the 40 MP guard) that is tiny on disk.
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))


def ff(*args: str) -> None:
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


@pytest.fixture(scope="session")
def media(tmp_path_factory) -> dict[str, Path]:
    d = tmp_path_factory.mktemp("media")
    v = lambda c, t: f"color=c={c}:s=640x360:r=25:d={t}"
    ff("-f", "lavfi", "-i", v("red", 3), "-f", "lavfi", "-i", v("blue", 3), "-f", "lavfi", "-i", v("green", 2),
       "-f", "lavfi", "-i", "sine=frequency=440:duration=5", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono",
       "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v];[3:a][4:a]concat=n=2:v=0:a=1,atrim=0:8[a]",
       "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-t", "8", str(d / "ad.mp4"))
    ff("-f", "lavfi", "-i", v("navy", 4), "-c:v", "libx264", "-pix_fmt", "yuv420p", str(d / "mute.mp4"))
    ff("-f", "lavfi", "-i", "color=c=black:s=32x32:r=1:d=181", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(d / "long.mp4"))
    ff("-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-c:a", "libmp3lame", str(d / "tone.mp3"))
    ff("-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-af", "volume=30", "-c:a", "pcm_s16le", str(d / "clipped.wav"))
    im = Image.new("RGB", (200, 100), (200, 30, 30))
    exif = im.getexif()
    exif[0x0112] = 6
    exif.get_ifd(0x8825)[2] = (51.0, 30.0, 0.0)
    im.save(d / "rotated.jpg", exif=exif)
    frames = [Image.new("RGB", (60, 40), c) for c in ((255, 0, 0), (0, 255, 0), (0, 0, 255))]
    frames[0].save(d / "anim.gif", save_all=True, append_images=frames[1:], duration=200, loop=0)
    Image.new("1", (9000, 9000)).save(d / "bomb.png")
    (d / "truncated.mp4").write_bytes((d / "ad.mp4").read_bytes()[:3000])
    return {p.stem: p for p in d.iterdir()} | {p.name: p for p in d.iterdir()}
