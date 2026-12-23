# Personal assistant services

The self-hosted tools from the Baaraku Agentic Workforce Blueprint v1.1 (pack 15, Executive / Operations, and the
shared core). The person approved the full list on 2026-12-07. The list itself, with each tool's licence, pinned
version and status, lives in `platform/integrations/assistant-tools.ts` and shows on
**Console → Integrations → Personal assistant tools**.

None of these run inside the Cloudflare Worker. Like the research engines, they run on the owner's Mac for now; a
production server is still to be chosen.

## Run one

```bash
cp services/assistant/.env.example services/assistant/.env   # fill in the secrets (openssl rand -hex 32)
npm run assistant:up -- --profile presidio                     # any profiles from the table
```

Then set the tool's address in `.env.local` (a Worker variable in production) and paste its access token on the
tool's console page. The console checks the health address with that token before saving it.

| Profile | Tool | Image (pinned) | Local address | Health path | Checked here |
| --- | --- | --- | --- | --- | --- |
| presidio | Microsoft Presidio (MIT) | presidio-analyzer / presidio-anonymizer 2.2.362 | 127.0.0.1:8201 / 8202 | /health | Ran; found a name and a phone number |
| docling | Docling Serve CPU (MIT) | docling-serve-cpu v1.41.0 | 127.0.0.1:8203 | /health | Not pulled: this cloud sandbox can't download from ghcr.io |
| activepieces | Activepieces CE (MIT core) | activepieces 0.94.0 | 127.0.0.1:8205 | /api/v1/flags | Started; the sandbox has no IPv6, which it needs, so check on the Mac |
| chatwoot | Chatwoot CE (MIT core) | chatwoot v4.20.3-ce | 127.0.0.1:8206 | /api | Ran; /api answered with version 4.20.3, queues and data ok |
| livekit | LiveKit server (Apache-2.0), Phase 3 | livekit-server v1.13.11 | 127.0.0.1:8207 | / | Ran; answered OK |
| kokoro | Kokoro-FastAPI CPU (Apache-2.0), Phase 3 | kokoro-fastapi-cpu v0.10.0 | 127.0.0.1:8208 | /health | Not pulled: ghcr.io again |

Addresses for the console, matching the table: `ASSISTANT_PRESIDIO_URL=http://127.0.0.1:8201`,
`ASSISTANT_PRESIDIO_ANONYMIZER_URL=http://127.0.0.1:8202`, `ASSISTANT_DOCLING_URL=http://127.0.0.1:8203`,
`ASSISTANT_ACTIVEPIECES_URL=http://127.0.0.1:8205`, `ASSISTANT_CHATWOOT_URL=http://127.0.0.1:8206`,
`ASSISTANT_LIVEKIT_URL=http://127.0.0.1:8207`, `ASSISTANT_KOKORO_URL=http://127.0.0.1:8208`. Plain http is accepted
for localhost outside production only; production addresses must be https.

Presidio, LiveKit and Kokoro have no login of their own. Keep them on 127.0.0.1 or behind a gateway that checks the
token pasted on the console; never expose them to the internet as they are.

## Not in the compose file yet

- **RAGFlow** (Apache-2.0): run RAGFlow's own docker compose at `v1.0.0`. It needs Elasticsearch (or Infinity),
  MySQL, MinIO and Redis, and 16 GB+ of memory.
- **Code libraries that need our own small service around them** (same `/health` and bearer-token contract as the
  engines): LangGraph 1.2.25, AgentScope 2.0.12, Mem0 (mem0ai 2.2.1, because Mem0's published server image is
  arm64-only and last updated September 2025), browser-use 1.0.9, Stagehand 4.5.0, Open Deep Research, Pipecat 1.18.0,
  CosyVoice.
- **DSPy 3.5.0 and GEPA 0.1.4** run inside the offline evaluation job, so there's nothing to connect.

## Licence rules

Only the blueprint's green list is used. The red list (n8n, Dify, Windmill, TEN Framework, Fish Speech, Skyvern,
Firecrawl, Nango) is kept out by a test. Activepieces, Chatwoot and Langfuse are used for their MIT core only:
community images, and no enterprise folders.
