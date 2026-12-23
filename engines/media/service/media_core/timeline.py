# SPDX-License-Identifier: Apache-2.0
"""Everything on one timeline (frames and what was seen in them, speech, silences, scene cuts) and the flags that
come from lining them up. Every flag carries a time range and points at the frames or transcript lines it is based
on. Pure functions: no decoder, no model."""
from __future__ import annotations

import re

from .frames import fmt

_NUM = re.compile(r"(?:[$£€]\s?\d[\d,]*(?:\.\d+)?|\d+(?:\.\d+)?\s?%|\d+(?:\.\d+)?\s?(?:percent|off|dollars|pounds|euros))", re.I)
_WORD = re.compile(r"[a-z]{4,}", re.I)
STOP = {"this", "that", "with", "your", "from", "have", "will", "what", "when", "they", "there", "their", "just", "about", "more", "into", "here", "were"}


def _nums(text: str) -> set[str]:
    out = set()
    for m in _NUM.findall(text):
        n = re.sub(r"[^\d.]", "", m.lower().replace("percent", "%"))
        unit = "%" if ("%" in m or "percent" in m.lower()) else ("$" if re.search(r"[$£€]|dollar|pound|euro", m, re.I) else "")
        out.add(n.rstrip(".") + unit)
    return out


def _flag(code: str, severity: str, a: float, b: float, message: str, frames: list[int] | None = None, lines: list[int] | None = None) -> dict:
    return {"code": code, "severity": severity, "from": round(a, 2), "to": round(b, 2), "range": f"{fmt(a)}–{fmt(b)}",
            "message": message, "frames": frames or [], "lines": lines or []}


def build(*, kind: str, duration: float, frames: list[dict], speech: dict | None, sound: dict | None, cuts: list[float]) -> dict:
    """The timeline and its flags. `frames` are aligned observations (t, text_on_screen, brand_visible, ...)."""
    segs = (speech or {}).get("segments") or []
    events = [{"t": f["t"], "type": "frame", "frame": i} for i, f in enumerate(frames)]
    events += [{"t": c, "type": "cut"} for c in cuts]
    events += [{"t": s["from"], "to": s["to"], "type": "speech", "line": i} for i, s in enumerate(segs)]
    events += [{"t": s["from"], "to": s["to"], "type": "silence"} for s in (sound or {}).get("silences") or []]
    events.sort(key=lambda e: (e["t"], e["type"]))
    flags: list[dict] = []
    visual = kind in ("video", "image") and frames
    # Frames somebody described. The rest (no vision model, or one it skipped) prove nothing is missing from the ad.
    looked = {i for i, f in enumerate(frames) if "brand_visible" in f and not f.get("missing")}

    if visual and kind == "video":
        hook = [i for i, f in enumerate(frames) if f["t"] <= 3.0]
        if hook and looked.issuperset(hook) and not any(frames[i].get("product_visible") or frames[i].get("brand_visible") or frames[i].get("people") for i in hook):
            flags.append(_flag("hook_empty", "high", 0, 3, "In the first 3 seconds there is no product, brand or person on screen; people may scroll past.", hook))
        brand = next((i for i, f in enumerate(frames) if f.get("brand_visible")), None)
        if brand is None:
            if looked:
                flags.append(_flag("brand_missing", "high", 0, duration, "No brand or logo was seen in any frame we looked at."))
        elif frames[brand]["t"] > 5.0:
            flags.append(_flag("brand_late", "medium", 0, frames[brand]["t"], f"The brand first appears at {fmt(frames[brand]['t'])}.", [brand]))
        cta = [i for i, f in enumerate(frames) if f.get("cta_visible")]
        if not cta:
            if len(frames) - 1 in looked:  # calls to action sit at the end
                flags.append(_flag("cta_missing", "high", max(0, duration - 3), duration, "No call to action was seen on screen."))
        else:
            span = frames[cta[-1]]["t"] - frames[cta[0]]["t"]
            if len(cta) == 1 or span < 1.5:
                flags.append(_flag("cta_brief", "medium", frames[cta[0]]["t"], frames[cta[-1]]["t"] + 1, "The call to action is only on screen briefly (under about 1.5 seconds in the frames we looked at).", cta))
    if visual:
        for i, f in enumerate(frames):
            words = sum(len(t.split()) for t in f.get("text_on_screen") or [])
            if words > 25 or f.get("phone_legibility") == "poor":
                flags.append(_flag("text_dense", "medium", f["t"], f["t"] + 1, f"At {fmt(f['t'])} there is a lot of text, or it's hard to read on a phone.", [i]))

    # Spoken numbers vs on-screen numbers within 3 seconds of each other.
    for li, s in enumerate(segs):
        said = _nums(s["text"])
        if not said or not visual:
            continue
        near = [i for i, f in enumerate(frames) if s["from"] - 3 <= f["t"] <= s["to"] + 3]
        shown = set().union(*[_nums(" ".join((frames[i].get("text_on_screen") or []) + (frames[i].get("price_or_offer") or []))) for i in near]) if near else set()
        same_unit = {x for x in shown if x[-1:] in {y[-1:] for y in said}}
        if same_unit and not (said & shown):
            flags.append(_flag("number_mismatch", "high", s["from"], s["to"],
                               f"The voice says {', '.join(sorted(said))} at {fmt(s['from'])} but the screen shows {', '.join(sorted(same_unit))}.", near, [li]))

    # Sound-off: how much of what is said also appears as text.
    if kind == "video" and segs and looked:
        spoken = {w.lower() for s in segs for w in _WORD.findall(s["text"])} - STOP
        shown_words = {w.lower() for f in frames for t in (f.get("text_on_screen") or []) for w in _WORD.findall(t)}
        share = len(spoken & shown_words) / len(spoken) if spoken else 1.0
        if share < 0.2:
            flags.append(_flag("sound_off_unclear", "medium", 0, duration, "Most of the message is only spoken; with the sound off (how most feeds play) it may not make sense."))
    if kind in ("video", "audio") and sound:
        if sound.get("silences") and sound["silences"][0]["from"] <= 0.1 and sound["silences"][0]["to"] >= 2.0 and kind == "video":
            flags.append(_flag("silent_opening", "low", 0, sound["silences"][0]["to"], "The first seconds are silent."))
        if (sound.get("clipped_share") or 0) > 0.001:
            flags.append(_flag("clipping", "medium", 0, duration, "The sound is distorted in places (clipping)."))
        lufs = sound.get("loudness_lufs")
        if lufs is not None and lufs < -30:
            flags.append(_flag("too_quiet", "low", 0, duration, f"The sound is quiet ({lufs} LUFS); most platforms play around -14."))
        if lufs is not None and lufs > -8:
            flags.append(_flag("too_loud", "low", 0, duration, f"The sound is very loud ({lufs} LUFS) and may be turned down by the platform."))
    order = {"high": 0, "medium": 1, "low": 2}
    flags.sort(key=lambda f: (order[f["severity"]], f["from"]))
    return {"events": events[:600], "flags": flags[:40]}
