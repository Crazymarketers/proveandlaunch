# SPDX-License-Identifier: Apache-2.0
"""Safe image decoding. Pillow decodes; a size-bomb guard runs first; orientation is fixed from EXIF; every bit of
metadata (location, camera, author) is dropped; the original resolution is recorded; the analysis copy is a plain
JPEG. Animated GIF and WebP give several frames with their times, like a short video."""
from __future__ import annotations

import warnings
from dataclasses import dataclass
from pathlib import Path

from PIL import Image, ImageOps

try:
    import pillow_heif  # HEIC/HEIF; AVIF is native in Pillow 11.3+

    pillow_heif.register_heif_opener()
except ImportError:  # pragma: no cover - the image installs it
    pass

MAX_PIXELS = 40_000_000  # 40 MP, about 8000 x 5000
MAX_ANIMATED_FRAMES = 8


class ImageRefused(Exception):
    """The image can't be used. The message is safe to show."""


@dataclass(frozen=True)
class Decoded:
    """An image after safe decoding: size and whether it is animated."""
    width: int
    height: int
    animated: bool
    frames: list[Path]
    times: list[float]
    had_metadata: bool


def decode(path: Path, out: Path, max_side: int = 1536) -> Decoded:
    """Decodes an image with a pixel cap (stops decompression bombs) and writes a resized copy for the model."""
    out.mkdir(parents=True, exist_ok=True)
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(path) as probe:
                probe.verify()
            im = Image.open(path)
            im.load()
    except (Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise ImageRefused("That image is too large to read safely (over 40 megapixels).") from None
    except Exception:
        raise ImageRefused("That image couldn’t be read. It may be damaged.") from None
    width, height = im.size
    had_metadata = bool(im.info.get("exif") or im.info.get("xmp") or im.getexif())
    n = getattr(im, "n_frames", 1)
    frames, times = [], []
    if n > 1:
        idx = sorted({round(i * (n - 1) / (MAX_ANIMATED_FRAMES - 1)) for i in range(MAX_ANIMATED_FRAMES)}) if n > MAX_ANIMATED_FRAMES else list(range(n))
        t, at = 0.0, {}
        for i in range(n):
            im.seek(i)
            at[i] = t
            t += (im.info.get("duration") or 100) / 1000
        for k, i in enumerate(idx):
            im.seek(i)
            frames.append(_save(im, out / f"frame_{k:02d}.jpg", max_side))
            times.append(round(at[i], 3))
    else:
        frames.append(_save(ImageOps.exif_transpose(im), out / "frame_00.jpg", max_side))
        times.append(0.0)
    return Decoded(width=width, height=height, animated=n > 1, frames=frames, times=times, had_metadata=had_metadata)


def _save(im: Image.Image, f: Path, max_side: int) -> Path:
    rgb = im.convert("RGB")
    rgb.thumbnail((max_side, max_side))
    clean = Image.new("RGB", rgb.size)  # a fresh image carries no EXIF, XMP or ICC text
    clean.paste(rgb)
    clean.save(f, "JPEG", quality=85)
    return f
