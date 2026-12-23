# SPDX-License-Identifier: Apache-2.0
"""The `analyse` scenario: one uploaded file in, one creative evidence record out.

checking → scanning → reading → frames → listening → looking → timeline. Anything the file fails (wrong type, too
long, a virus, an unreadable stream) comes back as a refused record with a message safe to show, not a crash. What
couldn't be done (no speech-to-text model, no sound track) is listed under `limitations` and makes coverage
"partial"; nothing is guessed to fill the gap. The record's text (on-screen text, transcript) is the business's ad,
untrusted: the app fences it before any model sees it.
"""
from __future__ import annotations

import base64
import io
from pathlib import Path
from typing import Literal

from PIL import Image
from pydantic import BaseModel, Field

from . import audio, frames as F, images, observe, timeline
from .probe import probe
from .sandbox import ToolFailed
from .scan import ScanUnavailable, default_scanner
from .sniff import LIMITS, matches, sniff
from .speech import default_transcriber

SOURCE = "media/source"
RESULT_IMAGE_BUDGET = 820_000  # bytes of base64 images in the result (the kit caps a result at 1 MB of JSON)


class AnalyseInputs(BaseModel):
    """What the app sends to analyse one uploaded file: its kind, type and size (checked again here against the limits)."""
    kind: Literal["image", "video", "audio"]
    mime: str = Field(max_length=40)
    bytes: int = Field(ge=1, le=LIMITS["video"][0])
    quality: Literal["standard", "deep"] = "standard"
    language: str | None = Field(default=None, pattern=r"^[a-z]{2}$")
    observe: bool = True


def _refused(reason: str, message: str) -> dict:
    return {"status": "refused", "reason": reason, "message": message}


def _b64(path: Path, side: int, quality: int) -> str:
    im = Image.open(path).convert("RGB")
    im.thumbnail((side, side))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=quality)
    return base64.b64encode(buf.getvalue()).decode()


def _pack(files: list[Path], sheet: Path | None) -> tuple[list[str | None], str | None]:
    """Frames (and the storyboard) as small JPEGs inside the result, within budget. Frames that don't fit are None."""
    board = _b64(sheet, 1280, 70) if sheet else None  # four rows of upright frames stay readable
    left = RESULT_IMAGE_BUDGET - len(board or "")
    out: list[str | None] = []
    for f in files:
        b = _b64(f, 384, 60)
        out.append(b if len(b) <= left else None)
        left -= len(b) if out[-1] else 0
    return out, board


def run(inputs: AnalyseInputs, ctx, *, scanner=None, transcriber=None, observer_factory=observe.Observer) -> dict:
    """Analyses one file: virus scan, decode in a sandbox, then look, listen and transcribe. Returns facts as text only, for the evidence record."""
    scanner = scanner or default_scanner()
    transcriber = transcriber or default_transcriber()
    work = Path(ctx.workdir)
    src = work / SOURCE
    limitations: list[str] = []

    ctx.report_phase("checking")
    if not src.is_file():
        return _refused("missing", "The file didn’t arrive. Upload it again.")
    size = src.stat().st_size
    max_bytes, max_seconds = LIMITS[inputs.kind]
    if size != inputs.bytes or size > max_bytes:
        return _refused("size", "The file isn’t the size it should be. Upload it again.")
    with src.open("rb") as f:
        found = sniff(f.read(64))
    if not matches(found, inputs.kind, inputs.mime):
        return _refused("type", "The file isn’t the type it claims to be.")

    ctx.report_phase("scanning")
    try:
        threat = scanner.scan(src)
    except ScanUnavailable:
        raise  # fail closed: the run fails and the app retries later; the file is never decoded unscanned
    if threat:
        return _refused("virus", "This file was flagged by our virus scan and has not been used.")

    ctx.report_phase("reading")
    out_frames = work / "frames"
    record: dict = {"status": "ready", "kind": inputs.kind, "mime": inputs.mime, "bytes": size, "quality": inputs.quality}
    picks: list[F.Pick] = []
    files: list[Path] = []
    cuts: list[float] = []
    duration = 0.0
    p = None
    try:
        if inputs.kind == "image":
            d = images.decode(src, out_frames)
            record.update(width=d.width, height=d.height, animated=d.animated, metadata_removed=d.had_metadata)
            files, picks = d.frames, [F.Pick(t, "frame") for t in d.times]
            duration = d.times[-1] if d.animated else 0.0
        else:
            p = probe(src)
            duration = p.duration
            if duration <= 0:
                return _refused("unreadable", "The file couldn’t be read. It may be damaged.")
            if duration > max_seconds:
                return _refused("length", f"{'Videos' if inputs.kind == 'video' else 'Sound files'} can be up to {max_seconds // 60} minutes long.")
            if inputs.kind == "video" and not p.has_video:
                return _refused("type", "That file has no picture. Upload it as a sound file instead.")
            if inputs.kind == "audio" and not p.has_audio:
                return _refused("type", "That file has no sound.")
            record.update(duration_seconds=duration, width=p.width, height=p.height, aspect=p.aspect, fps=p.fps,
                          has_audio=p.has_audio, subtitle_tracks=p.subtitles, container=p.container)
            if p.subtitles:
                limitations.append("Attached subtitle tracks are counted but not read yet; burned-in text is read from the frames.")
    except images.ImageRefused as e:
        return _refused("unreadable", str(e))
    except ToolFailed as e:
        return _refused("unreadable", str(e))

    sheet, board_times = None, []
    if inputs.kind == "video":
        ctx.report_phase("frames")
        cuts = F.scene_cuts(src)
        picks = F.choose(duration, cuts, inputs.quality)
        files = F.extract(src, picks, out_frames)
        record["scene_cuts"] = cuts[:200]
    if len(files) > 1:
        board = F.on_storyboard(len(files))
        board_times = [picks[i].t for i in board]
        sheet = F.storyboard([files[i] for i in board], board_times, work / "storyboard.jpg")

    speech = sound = None
    if inputs.kind == "audio" or (p is not None and p.has_audio):
        ctx.report_phase("listening")
        wav = audio.extract_wav(src, work, max_seconds)
        sound = audio.measure(wav).as_dict()
        speech = transcriber.transcribe(wav, inputs.language)
        if speech is None:
            limitations.append("Speech-to-text isn’t installed on this service, so there is no transcript.")
        elif speech["segments"] and sum(s["to"] - s["from"] for s in speech["segments"]) > 0:
            talk = sum(s["to"] - s["from"] for s in speech["segments"])
            sound["speech_share"] = round(min(1.0, talk / max(0.1, sound["seconds"])), 3)
            words = sum(len(s["text"].split()) for s in speech["segments"])
            sound["words_per_minute"] = round(words / (talk / 60), 1) if talk else None
        limitations.append("Tone, mood and music are not judged: only measured sound facts and the transcript.")
    elif inputs.kind == "video":
        limitations.append("The video has no sound track.")

    seen, composition, unreadable = [], "", []
    if files and inputs.observe:
        ctx.report_phase("looking")
        obs = observer_factory(ctx)
        s = obs.storyboard(sheet, board_times) if (sheet is not None and inputs.quality == "standard") else obs.frames(files, [x.t for x in picks])
        seen, composition, unreadable = observe.align(s, [x.t for x in picks]), s.composition, s.could_not_read
        record["vision_calls"] = obs.calls
    elif files:
        limitations.append("Frames were not described by the vision model for this file.")

    ctx.report_phase("timeline")
    tl = timeline.build(kind=inputs.kind, duration=duration, frames=seen or [{"t": x.t} for x in picks], speech=speech, sound=sound, cuts=cuts)
    packed, board = _pack(files, sheet)
    if any(b is None for b in packed):
        limitations.append("Some frames were too many to include as pictures; their observations are still included.")
    record.update(
        frames=[{"t": x.t, "why": x.why, "jpeg": b, **({"seen": seen[i]} if seen else {})} for i, (x, b) in enumerate(zip(picks, packed))],
        storyboard=board, composition=composition, could_not_read=unreadable, transcript=speech, sound=sound,
        timeline=tl["events"], flags=tl["flags"], limitations=limitations,
        coverage="partial" if any(("isn’t installed" in x) or ("not described" in x) or ("too many" in x) for x in limitations) else "complete",
        analysed_by={"scanner": scanner.name, "transcriber": transcriber.name, "vision_model": ctx.llm_model if seen else None,
                     "frames_max": F.MAX_FRAMES[inputs.quality], "frame_width": 768, "observe_mode": ("storyboard" if inputs.quality == "standard" else "frames") if seen else None},
    )
    return record
