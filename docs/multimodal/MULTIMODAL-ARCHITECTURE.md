# Multimodal architecture

## Path of a file

1. **Upload** (`app/marketing/research/upload-media.ts`, client). The browser splits the file into 8 MB parts and hashes
   each one (SHA-256). The first bytes go to `startMediaUploadAction`, which sniffs the real type
   (`products/prove/research/media/formats.ts`) and refuses anything not on the list before a single part is stored.
2. **Parts** go to `PUT /api/research/media/{assetId}/parts/{n}` (`app/api/research/media/[assetId]/parts/[n]/route.ts`):
   same-origin check, `research.workspace` permission, body capped at 8 MB, hash checked. Server actions are capped at
   2 MB, so parts use a route handler.
3. **Storage** (`products/prove/research/media/store.ts`): each part is encrypted with the business's key and stored in R2
   (`AD_IMAGES` bucket, `research/{tenant}/media/...`) or, without R2, in `research.media_parts`. Rows live in
   `research.media_assets` with row-level security. Quota: 5 GB per business; files are deleted 90 days after last use
   (voice answers for the smart brief after 1 day).
4. **Analysis job** (`products/prove/research/media/analysis.ts`, run from `/api/jobs/run`): sends the decrypted parts to the
   media service, waits, validates the record (`checkRecord`) and stores it encrypted in `research.creative_evidence`.
5. **Media service** (`engines/media`, port 8106, local only for now): scans with ClamAV (fails closed), checks the
   streams with ffprobe in a sandbox, extracts frames and sound, transcribes speech with Faster-Whisper on the machine,
   and asks one image-capable model what it sees in the storyboard. Returns the **evidence record**.
6. **Evidence** feeds research: the Ad test's expert critique and timestamp feedback, and the "media" evidence source
   (`products/prove/research/media/evidence-source.ts`) that grounds personas for every model.
7. **Results and learning**: "Ad by ad" on the results page, "What we saw and heard" in the wizard, "Seeing and
   listening" on the console, the owner's files panel, and "Ad by ad: predicted vs real" in the Learning area.

## Smart brief

`products/prove/research/brief/` with migration 0055. A business types or speaks about itself (voice answers are uploaded with
purpose `voice` and transcribed by the media service's `transcribe` scenario), adds a URL and audience; the `brief`
scenario reads the page through a safe fetcher (`webpage.py`: no private addresses, 3 redirects, 1.5 MB, 8 s) and
suggests every field with its sources. Owners and the marketing team keep, change or replace each suggestion.

## Boundaries

- The research module owns the media tables; other modules call its exported functions (`mediaSummaryFor`,
  `adCreatives`, `seeingAndListening`).
- Businesses never see engine, model or provider names; only the super admin console does.
- File contents never leave the business: no cross-business data, no training on customer files.
