# services/voice: our own voice network

Step 2 of the voice blueprint (`docs/call-center-blueprint.md`). The servers that carry calls between businesses on our
platform and the telcos and carriers we connect to directly. The app (on Cloudflare) never carries audio: it holds the
trunks, rate decks, routes, numbers and limits (step 1, `products/voice/voice`), and these servers do what those tables say.

Countries served: Nigeria, the US and the UK (owner, 21 Dec 2026). Everything else is refused at the edge.

## What runs in each point of presence (PoP)

| Container | Program | Job |
| --- | --- | --- |
| `edge` | Kamailio (`kamailio/kamailio.cfg`) | The SIP front door. Accepts calls only from our app side and from live trunks' addresses; checks the business, its caller ID, countries, premium block, calls per second and channels; tries up to 3 trunks in the planned order (fail-over on 5xx, timeouts and no answer within 4 s); answers carriers' password challenges; sends incoming calls for our numbers to the app side with the owner set by us. Emergency numbers skip every business limit. |
| `agent` | `agent/agent.py` (same image as `edge`) | Every minute pulls `/api/voice/network-config` with this server's own token (no redirects followed), checks every field, resolves trunk host names itself and drops any address inside our network, writes the edge's tables atomically and reloads it. Keeps the last good tables when anything is wrong. Refuses a snapshot that would drop more than half the routes. |
| `media` | rtpengine | Carries the audio: the edge points both sides at it, so carriers never see a caller's own address. |

jambonz and its FreeSWITCH media servers (the Voice API, IVR, queues) arrive with step 4 and sit behind the edge as
"our app side". CGRateS (rating, balances) arrives with step 3.

## Why the edge never logs in to the database

The edge is on the public internet with SIP open to the world. It gets a snapshot holding only what routing needs
(`products/voice/voice/netconfig.ts`), over HTTPS with a token, with trunk passwords encrypted under a key only the PoPs hold.
If the app is down, calls keep flowing on the last good tables.

## Files

| Path | What |
| --- | --- |
| `kamailio/kamailio.cfg` | The edge's routing logic (comments explain each rule) |
| `kamailio/Dockerfile`, `rtpengine/Dockerfile` | Images, pinned to the Ubuntu 24.04 packages the rig tests |
| `agent/agent.py`, `agent/test_agent.py` | Config agent and its tests |
| `rig/test_rig.py`, `rig/sipcall.py`, `rig/scenarios/` | Live-call rig: a real Kamailio and rtpengine, the real agent, SIPp fake carriers on 127.0.0.x |
| `compose.yaml` | One PoP: edge, agent, media (host networking, read-only, no capabilities) |
| `deploy/deploy.sh`, `deploy/firewall.nft`, `deploy/pops/*.env.example` | Deploying to the two PoPs (Lagos; Frankfurt for UK, US and wholesale) |

## Running the tests

```bash
cd services/voice
python -I -m pytest agent -q          # needs: pip install -r agent/requirements.txt -r agent/requirements-test.txt
sudo apt install kamailio sip-tester rtpengine-daemon
python -I -m pytest rig -q            # 15 live-call tests on loopback, no carriers, no money
```

CI: `.github/workflows/voice.yml` runs both, builds the images and checks the config inside them.

The rig proves: fail-over from a refusing trunk; our control header never reaches a carrier; caller ID must be the
business's own number; unknown businesses and sources refused; countries (Caribbean +1 is never the US), premium
ranges, no-route; channels and calls per second; emergency calls go through at zero channels and without a business;
incoming calls reach the app with the owner set by us even when a carrier forges the header; invalid caller IDs
refused; a stranger can't use the edge as a relay with a forged in-call request; only the checked caller number reaches
a carrier (P-Asserted-Identity is ours, forged identity headers are removed); an emergency call from a number we don't
hold goes out withheld; an emergency number with no route is answered and logged as an error; the agent reloads a
running edge; audio is anchored on the media relay.

## Deploying a PoP

1. A server (Ubuntu 24.04, Docker) with a fixed public address. Two per PoP for fail-over.
2. On the server, create `/opt/proveandlaunch/voice/.env` from `deploy/pops/<pop>.env.example`. Each server gets its
   own `VOICE_CONFIG_TOKEN` (`openssl rand -hex 24`); add `<server-name>:<sha256 of it>` to the app's
   `VOICE_CONFIG_TOKENS` (`printf %s "$TOKEN" | sha256sum`). `VOICE_CONFIG_KEY` is the app's Worker secret of the same
   name (`openssl rand -base64 32`). Set `VOICE_EDGE_COUNT` to the number of edge servers in the PoP.
3. Edit the admin and internal addresses in `deploy/firewall.nft` (deploy.sh refuses the placeholder).
4. From the repository root: `services/voice/deploy/deploy.sh <ssh-host>`.

Before the first live trunk: move to supported Kamailio and rtpengine releases (finding S-408), narrow SIP in the
firewall to the carriers' published ranges, and give each carrier our IPs and codecs (blueprint section 12).

## Known limits (security review 2026-12-21)

- Channels and calls per second are counted by each edge on its own; each edge enforces 1/N of a business's limits
  (`VOICE_EDGE_COUNT`). Shared counters across edges (DMQ) are the better fix, before resellers or high volume (S-414).
- Incoming calls keep the carrier's headers other than ours; step 4 adds an allowlist and topology hiding before jambonz
  is behind the edge (S-414).
- The console doesn't yet show a red "no emergency route" state per country; the agent logs it as an error and writes it
  to `status.json` (S-414).

## Licences

Kamailio GPL-2.0, rtpengine GPL-3.0, SIPp GPL-2.0 (tests only): run unmodified as separate programs, so they don't
reach our code. Our config and agent are ours. Details in `docs/engine-licenses.md`.
