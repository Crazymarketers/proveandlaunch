# SPDX-License-Identifier: Apache-2.0
"""Timeline flags (pure) and the virus scanner client against a fake clamd."""
from __future__ import annotations

import socket
import struct
import threading
from pathlib import Path

import pytest

from media_core import timeline
from media_core.scan import Clamd, ScanUnavailable


def frame(t, **kw):
    return {"t": t, "text_on_screen": [], "people": "", "product_visible": False, "brand_visible": False, "cta_visible": False, "price_or_offer": [], "phone_legibility": "good", **kw}


def codes(r):
    return [f["code"] for f in r["flags"]]


class TestFlags:
    def test_empty_hook_late_brand_and_missing_cta(self):
        r = timeline.build(kind="video", duration=15, cuts=[], speech=None, sound=None,
                           frames=[frame(0), frame(1), frame(3), frame(8, brand_visible=True), frame(14)])
        assert codes(r) == ["hook_empty", "cta_missing", "brand_late"]
        late = next(f for f in r["flags"] if f["code"] == "brand_late")
        assert late["range"] == "0:00–0:08" and late["frames"] == [3]

    def test_voice_and_screen_disagree_on_the_offer(self):
        r = timeline.build(kind="video", duration=10, cuts=[], sound=None,
                           speech={"segments": [{"from": 4.0, "to": 6.0, "text": "Get 20% off today", "confidence": 0.9}]},
                           frames=[frame(0, brand_visible=True, product_visible=True), frame(5, text_on_screen=["15% OFF"], cta_visible=True), frame(9, cta_visible=True)])
        m = next(f for f in r["flags"] if f["code"] == "number_mismatch")
        assert "20%" in m["message"] and "15%" in m["message"] and m["lines"] == [0] and m["range"] == "0:04–0:06"

    def test_matching_numbers_are_fine(self):
        r = timeline.build(kind="video", duration=10, cuts=[], sound=None,
                           speech={"segments": [{"from": 4.0, "to": 6.0, "text": "Get 20 percent off", "confidence": 0.9}]},
                           frames=[frame(0, brand_visible=True), frame(5, text_on_screen=["20% OFF"], cta_visible=True), frame(9, cta_visible=True)])
        assert "number_mismatch" not in codes(r)

    def test_sound_off_brief_cta_dense_text_and_audio_problems(self):
        r = timeline.build(kind="video", duration=10, cuts=[1.0],
                           speech={"segments": [{"from": 0.5, "to": 9.0, "text": "Clinics lose patients every lunchtime because nobody answers the telephone", "confidence": 0.9}]},
                           sound={"silences": [{"from": 0.0, "to": 2.5}], "clipped_share": 0.01, "loudness_lufs": -35.0},
                           frames=[frame(0, people="one person at a desk"), frame(5, text_on_screen=["word " * 30], brand_visible=True), frame(9, cta_visible=True)])
        assert set(codes(r)) >= {"sound_off_unclear", "cta_brief", "text_dense", "silent_opening", "clipping", "too_quiet"}

    def test_nothing_is_called_missing_when_nobody_looked(self):
        """Without the vision model there are only frame times: "no logo was seen" would be a made-up fault."""
        r = timeline.build(kind="video", duration=15, cuts=[], speech=None, sound=None, frames=[{"t": 0.0}, {"t": 7.0}, {"t": 14.7}])
        assert codes(r) == []

    def test_a_frame_the_model_skipped_proves_nothing(self):
        r = timeline.build(kind="video", duration=15, cuts=[], speech=None, sound=None,
                           frames=[frame(0, missing=True), frame(3, brand_visible=True), frame(14.7, missing=True)])
        assert "hook_empty" not in codes(r)   # one opening frame wasn't described
        assert "cta_missing" not in codes(r)  # the end, where a call to action sits, wasn't described

    def test_events_are_in_time_order(self):
        r = timeline.build(kind="video", duration=6, cuts=[3.0], sound={"silences": [{"from": 4.0, "to": 6.0}]},
                           speech={"segments": [{"from": 0.2, "to": 2.0, "text": "hello there", "confidence": 1}]}, frames=[frame(0), frame(3.1)])
        assert [e["t"] for e in r["events"]] == sorted(e["t"] for e in r["events"])
        assert {e["type"] for e in r["events"]} == {"frame", "cut", "speech", "silence"}


class FakeClamd:
    def __init__(self, reply: bytes):
        self.reply, self.received = reply, b""
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(1)
        self.port = self.sock.getsockname()[1]
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        conn, _ = self.sock.accept()
        with conn:
            data = b""
            while True:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                data += chunk
                if data.endswith(struct.pack("!L", 0)):
                    break
            self.received = data
            conn.sendall(self.reply)


class TestClamd:
    def test_clean_file(self, tmp_path):
        f = tmp_path / "a.bin"
        f.write_bytes(b"x" * 100_000)
        c = FakeClamd(b"stream: OK\0")
        assert Clamd("127.0.0.1", c.port).scan(f) is None
        assert c.received.startswith(b"zINSTREAM\0") and c.received.endswith(struct.pack("!L", 0))

    def test_infected_file(self, tmp_path):
        f = tmp_path / "a.bin"
        f.write_bytes(b"X5O!P%@AP")
        assert Clamd("127.0.0.1", FakeClamd(b"stream: Eicar-Test-Signature FOUND\0").port).scan(f) == "Eicar-Test-Signature"

    def test_unreachable_scanner_fails_closed(self, tmp_path):
        f = tmp_path / "a.bin"
        f.write_bytes(b"x")
        s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
        with pytest.raises(ScanUnavailable):
            Clamd("127.0.0.1", port, timeout=1).scan(f)
