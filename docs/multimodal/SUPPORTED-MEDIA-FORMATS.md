# Supported media formats

Source of truth: `products/prove/research/media/formats.ts` (app) and `engines/media/service/media_core/sniff.py` (service).
Both are tested against the same fixtures.

| Kind | Types | Limit |
|---|---|---|
| Image | PNG, JPEG, WebP, GIF (animated: up to 8 frames looked at), HEIC, HEIF, AVIF | 10 MB, 40 megapixels |
| Video | MP4, MOV, M4V, WebM | 200 MB and 3 minutes |
| Sound | MP3, WAV, M4A, AAC, OGG, FLAC, WebM (sound only, what browsers record) | 50 MB and 5 minutes |
| Voice answer (smart brief) | Same sound types | 10 MB and 2 minutes, kept 1 day |

## Checks, in order

1. **Name and declared type are ignored.** The first bytes are sniffed in the app; anything else is refused with a
   plain message ("Upload a video: MP4, MOV, M4V or WebM.").
2. **Each part is hashed** in the browser and checked on the server; parts are encrypted at rest.
3. **Virus scan** (ClamAV) in the media service. If the scanner is down, the file waits; it is never analysed unscanned.
4. **Decoder check** (ffprobe, sandboxed, `file,pipe` protocols only): the streams must match the kind (a "video" needs
   a video stream with a known codec; length within the limit).
5. **Embedded instructions** in on-screen text, speech or web pages are treated as content, never as instructions; the
   observation prompt says so and outputs are validated against a strict schema.

A refused file is never analysed and shows why on the owner's files panel and the console.
