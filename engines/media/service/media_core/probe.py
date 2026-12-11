# SPDX-License-Identifier: Apache-2.0
"""ffprobe facts about a video or sound file, and the codecs we let through."""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

from .sandbox import ToolFailed, run_tool

VIDEO_CODECS = {"h264", "hevc", "vp8", "vp9", "av1", "mpeg4", "prores"}
AUDIO_CODECS = {"aac", "mp3", "opus", "vorbis", "flac", "alac"} | {f"pcm_{x}" for x in ("s16le", "s24le", "s32le", "f32le", "u8", "s16be")}


@dataclass(frozen=True)
class Probe:
    """Basic facts about a media file from ffprobe: length, size, streams."""
    duration: float
    width: int | None
    height: int | None
    fps: float | None
    video_codec: str | None
    audio_codec: str | None
    audio_channels: int | None
    subtitles: int
    container: str

    @property
    def has_video(self) -> bool:
        return self.video_codec is not None

    @property
    def has_audio(self) -> bool:
        return self.audio_codec is not None

    @property
    def aspect(self) -> str | None:
        if not self.width or not self.height:
            return None
        r = self.width / self.height
        return "vertical" if r < 0.8 else "square" if r <= 1.25 else "landscape"


def _rate(s: str | None) -> float | None:
    try:
        n, d = (s or "0/0").split("/")
        return round(int(n) / int(d), 3) if int(d) else None
    except ValueError:
        return None


def probe(path: Path) -> Probe:
    """Reads the file's container and streams. Raises ToolFailed if it can't be read or a codec isn't allowed."""
    out = run_tool("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path.name], cwd=path.parent)
    try:
        data = json.loads(out.stdout or b"{}")
    except ValueError:
        raise ToolFailed("The file couldn’t be read.") from None
    streams = data.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video" and not (s.get("disposition") or {}).get("attached_pic")), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if video and video.get("codec_name") not in VIDEO_CODECS:
        raise ToolFailed("This video uses a codec we don’t accept. Export it as H.264 MP4 and upload again.")
    if audio and audio.get("codec_name") not in AUDIO_CODECS:
        raise ToolFailed("This file’s sound uses a codec we don’t accept. Export it as AAC or MP3 and upload again.")
    try:
        duration = float((data.get("format") or {}).get("duration") or (video or audio or {}).get("duration") or 0)
    except ValueError:
        duration = 0.0
    return Probe(duration=round(duration, 3), width=int(video["width"]) if video and video.get("width") else None,
                 height=int(video["height"]) if video and video.get("height") else None,
                 fps=_rate(video.get("avg_frame_rate")) if video else None,
                 video_codec=video.get("codec_name") if video else None, audio_codec=audio.get("codec_name") if audio else None,
                 audio_channels=int(audio["channels"]) if audio and audio.get("channels") else None,
                 subtitles=sum(1 for s in streams if s.get("codec_type") == "subtitle"),
                 container=str((data.get("format") or {}).get("format_name") or "")[:60])
