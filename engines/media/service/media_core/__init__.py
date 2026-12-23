# SPDX-License-Identifier: Apache-2.0
"""ProveAndLaunch media service: turns an uploaded image, video or sound file into a creative evidence record.

Modules, in the order a file goes through them:
  sniff     what the file really is, from its bytes (mirrors products/prove/research/media/formats.ts)
  scan      virus scan (ClamAV clamd) before any decoder touches the file
  sandbox   runs ffmpeg/ffprobe with no shell, local files only, memory/CPU/time/file-size limits
  probe     ffprobe facts: length, size, frame rate, audio, subtitles
  images    safe image decoding: orientation, metadata stripped, size-bomb guard, analysis copy, animated frames
  frames    scene cuts, choosing frames where they matter, extracting them, the storyboard
  audio     sound measurements: loudness, peaks and clipping, silence, speech share
  speech    timestamped transcript (Faster-Whisper, local) behind a small interface
  observe   what the vision model sees in the frames, observed kept apart from interpreted
  timeline  everything on one timeline, and the flags with timestamp ranges
  analyse   the `analyse` scenario that runs all of the above
"""
