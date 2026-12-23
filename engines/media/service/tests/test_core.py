# SPDX-License-Identifier: Apache-2.0
"""Decoders, frames, images and sound on real files with known details."""
from __future__ import annotations

import shutil
from pathlib import Path

import pytest
from PIL import Image

from media_core import audio, frames as F, images
from media_core.probe import probe
from media_core.sandbox import Limits, ToolFailed, ToolTimedOut, run_tool
from media_core.sniff import sniff


def test_sniff_matches_the_app(media):
    assert sniff(media["ad.mp4"].read_bytes()[:64]) == ("video", "video/mp4")
    assert sniff(media["tone.mp3"].read_bytes()[:64]) == ("audio", "audio/mpeg")
    assert sniff(media["clipped.wav"].read_bytes()[:64]) == ("audio", "audio/wav")
    assert sniff(media["rotated.jpg"].read_bytes()[:64]) == ("image", "image/jpeg")
    assert sniff(media["anim.gif"].read_bytes()[:64]) == ("image", "image/gif")
    assert sniff(b"<svg xmlns='http://www.w3.org/2000/svg'/>") is None
    assert sniff(b"%PDF-1.7") is None


class TestSandbox:
    def test_web_addresses_are_refused_by_the_protocol_whitelist(self, tmp_path):
        with pytest.raises(ToolFailed):
            run_tool("ffprobe", ["-v", "error", "http://127.0.0.1:9/x.mp4"], cwd=tmp_path)

    def test_a_concat_list_pointing_at_the_web_is_refused(self, tmp_path, media):
        (tmp_path / "list.txt").write_text("ffconcat version 1.0\nfile 'http://127.0.0.1:9/a.mp4'\n")
        with pytest.raises(ToolFailed):
            run_tool("ffmpeg", ["-f", "concat", "-safe", "0", "-i", "list.txt", "-f", "null", "-"], cwd=tmp_path)

    def test_only_ffmpeg_and_ffprobe_run(self, tmp_path):
        with pytest.raises(ValueError):
            run_tool("sh", ["-c", "id"], cwd=tmp_path)

    def test_a_slow_decode_is_killed(self, tmp_path, media):
        with pytest.raises(ToolFailed, match="too long"):
            run_tool("ffmpeg", ["-f", "lavfi", "-i", "testsrc=s=1920x1080:d=600", "-f", "null", "-"], cwd=tmp_path, limits=Limits(wall_seconds=0.5))

    def test_memory_is_capped(self, tmp_path):
        with pytest.raises(ToolFailed):
            run_tool("ffmpeg", ["-f", "lavfi", "-i", "testsrc=s=8000x8000:d=1", "-f", "null", "-"], cwd=tmp_path, limits=Limits(memory_bytes=64 * 1024 * 1024))


class TestProbe:
    def test_reads_length_size_and_tracks(self, media):
        p = probe(media["ad.mp4"])
        assert 7.9 <= p.duration <= 8.2
        assert (p.width, p.height, p.aspect, p.fps) == (640, 360, "landscape", 25.0)
        assert p.video_codec == "h264" and p.audio_codec == "aac" and p.has_audio
        assert probe(media["mute.mp4"]).has_audio is False
        assert probe(media["tone.mp3"]).has_video is False

    def test_damaged_file_is_refused(self, media, tmp_path):
        bad = tmp_path / "bad.mp4"
        shutil.copy(media["truncated.mp4"], bad)
        with pytest.raises(ToolFailed):
            p = probe(bad)
            assert p.duration > 0  # a truncated file may still probe; then frame extraction fails
            F.extract(bad, [F.Pick(5.0, "cut")], tmp_path / "f")


class TestFrames:
    def test_finds_the_scene_cuts(self, media):
        cuts = F.scene_cuts(media["ad.mp4"])
        assert len(cuts) == 2 and abs(cuts[0] - 3.0) < 0.1 and abs(cuts[1] - 6.0) < 0.1

    def test_chooses_hook_cuts_and_end(self):
        picks = F.choose(8.0, [3.0, 6.0])
        whys = [(p.t, p.why) for p in picks]
        assert (0.0, "hook") in whys and (1.0, "hook") in whys and (2.0, "hook") in whys and (3.0, "hook") in whys
        assert any(p.why == "cut" and abs(p.t - 6.1) < 0.01 for p in picks)
        assert any(p.why == "end" and abs(p.t - 7.75) < 0.01 for p in picks)
        assert all(b.t - a.t >= F.MIN_GAP for a, b in zip(picks, picks[1:]))

    def test_caps_frames_and_keeps_hook_and_end_on_fast_cut_ads(self):
        cuts = [i * 0.6 for i in range(1, 50)]
        picks = F.choose(30.0, cuts)
        assert len(picks) == F.MAX_FRAMES["standard"]
        assert {p.why for p in picks} >= {"hook", "end", "cut"}
        assert len(F.choose(30.0, cuts, "deep")) == F.MAX_FRAMES["deep"]

    def test_fills_long_gaps(self):
        picks = F.choose(60.0, [])
        assert any(p.why == "fill" for p in picks)
        assert len(picks) == F.MAX_FRAMES["standard"] and max(b.t - a.t for a, b in zip(picks, picks[1:])) <= 14

    def test_extracts_the_right_frames_and_builds_a_storyboard(self, media, tmp_path):
        picks = [F.Pick(1.0, "hook"), F.Pick(4.0, "cut"), F.Pick(7.0, "end")]
        files = F.extract(media["ad.mp4"], picks, tmp_path / "f")
        colours = [Image.open(f).convert("RGB").getpixel((10, 10)) for f in files]
        assert colours[0][0] > 200 and colours[1][2] > 200 and colours[2][1] > 100  # red, blue, green
        sheet = F.storyboard(files, [p.t for p in picks], tmp_path / "s.jpg")
        assert Image.open(sheet).size == (960, 180)

    def test_the_storyboard_reaches_the_end_of_the_ad(self, media, tmp_path):
        """The call to action is at the end, so the last frames may never be the ones left off the storyboard."""
        picks = F.choose(60.0, [])
        assert len(picks) == F.MAX_FRAMES["standard"]
        assert F.on_storyboard(len(picks)) == list(range(12))
        deep = F.on_storyboard(F.MAX_FRAMES["deep"])
        assert len(deep) == F.STORYBOARD_FRAMES and deep[0] == 0 and deep[-1] == 23 and deep == sorted(set(deep))
        one = F.extract(media["ad.mp4"], [F.Pick(1.0, "hook")], tmp_path / "f")[0]
        sheet = F.storyboard([one] * 12, [float(i) for i in range(12)], tmp_path / "s.jpg")
        assert Image.open(sheet).size == (960, 720)

    def test_a_sound_track_longer_than_the_picture_still_gives_an_end_frame(self, tmp_path):
        """Files often run on a little after the last picture: asking for a frame there gives none, and that must not end the run."""
        import subprocess
        src = tmp_path / "long-sound.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64:d=2:r=10", "-f", "lavfi", "-i", "sine=d=4",
                        "-pix_fmt", "yuv420p", "-y", str(src)], check=True)
        files = F.extract(src, [F.Pick(0.0, "hook"), F.Pick(3.75, "end")], tmp_path / "f")
        assert len(files) == 2 and all(f.is_file() for f in files)

    def test_looks_earlier_when_ffmpeg_calls_a_missing_picture_an_error(self, tmp_path, monkeypatch):
        """ffmpeg 7 (in the image) fails when there is no picture at that time; ffmpeg 6 says nothing. Both mean: look earlier."""
        def run(tool, args, cwd):
            if float(args[1]) > 2:
                raise ToolFailed("no picture there")
            Path(args[-1]).write_bytes(b"jpeg")
        monkeypatch.setattr(F, "run_tool", run)
        assert len(F.extract(tmp_path / "ad.mp4", [F.Pick(3.75, "end")], tmp_path / "f")) == 1

    def test_a_file_that_takes_too_long_is_not_tried_again(self, tmp_path, monkeypatch):
        calls = []
        def run(tool, args, cwd):
            calls.append(args)
            raise ToolTimedOut("The file took too long to read.")
        monkeypatch.setattr(F, "run_tool", run)
        with pytest.raises(ToolTimedOut):
            F.extract(tmp_path / "ad.mp4", [F.Pick(3.75, "end")], tmp_path / "f")
        assert len(calls) == 1


class TestImages:
    def test_fixes_orientation_and_drops_location(self, media, tmp_path):
        d = images.decode(media["rotated.jpg"], tmp_path)
        out = Image.open(d.frames[0])
        assert out.size == (100, 200)
        assert d.had_metadata and not out.getexif() and "exif" not in out.info

    def test_animated_gif_gives_frames_with_times(self, media, tmp_path):
        d = images.decode(media["anim.gif"], tmp_path)
        assert d.animated and d.times == [0.0, 0.2, 0.4] and len(d.frames) == 3

    def test_refuses_a_decompression_bomb(self, media, tmp_path):
        with pytest.raises(images.ImageRefused, match="too large"):
            images.decode(media["bomb.png"], tmp_path)

    def test_refuses_a_damaged_image(self, tmp_path, media):
        bad = tmp_path / "bad.jpg"
        bad.write_bytes(media["rotated.jpg"].read_bytes()[:100])
        with pytest.raises(images.ImageRefused):
            images.decode(bad, tmp_path / "o")


class TestSound:
    def test_measures_loudness_and_finds_the_silence(self, media, tmp_path):
        wav = audio.extract_wav(media["ad.mp4"], tmp_path, 180)
        s = audio.measure(wav)
        assert 7.9 <= s.seconds <= 8.1
        assert s.loudness_lufs is not None and -30 < s.loudness_lufs < 0
        assert len(s.silences) == 1 and abs(s.silences[0][0] - 5.0) < 0.3 and s.silences[0][1] >= 7.9
        assert s.clipped_share == 0

    def test_detects_clipping(self, media, tmp_path):
        s = audio.measure(audio.extract_wav(media["clipped.wav"], tmp_path, 300))
        assert s.clipped_share > 0.01


def test_a_sound_only_webm_may_be_claimed_as_sound():
    from media_core.sniff import matches
    webm = sniff(b"\x1a\x45\xdf\xa3\x9f\x42\x82\x84webm" + b"\0" * 50)
    assert matches(webm, "audio", "audio/webm") and matches(webm, "video", "video/webm")
    assert not matches(webm, "audio", "audio/ogg") and not matches(("audio", "audio/ogg"), "audio", "audio/webm")
    assert not matches(None, "audio", "audio/webm")
