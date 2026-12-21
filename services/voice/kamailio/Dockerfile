# The SIP edge image: Kamailio plus the config agent (they share the reload socket and the live tables).
#
# Versions are pinned to exactly what the rig (rig/test_rig.py) runs on Ubuntu 24.04, so what is tested is what runs.
# Before the first live trunk this moves to a supported Kamailio 6.x and rtpengine LTS build (docs/findings.md S-408).
# Build from services/voice:  docker build -f kamailio/Dockerfile -t voice-edge .
FROM ubuntu:24.04

ARG KAMAILIO_VERSION=5.7.4-1build7
ARG CRYPTOGRAPHY_VERSION=41.0.7-4ubuntu0.4

# Distribution packages only (signed by Ubuntu): no pip, no third-party repository at build time.
RUN apt-get update \
 && apt-get install -y --no-install-recommends kamailio=${KAMAILIO_VERSION} python3 python3-cryptography=${CRYPTOGRAPHY_VERSION} ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /etc/kamailio/live /run/kamailio \
 && chown -R kamailio:kamailio /etc/kamailio/live /run/kamailio

COPY kamailio/kamailio.cfg /etc/kamailio/kamailio.cfg
COPY agent/agent.py /opt/agent/agent.py

# Defaults for one PoP; deploy/pops/<pop>.env overrides them. Secrets are never baked in.
ENV CTL_SOCK=unix:/run/kamailio/kamailio_ctl \
    KAMCMD="kamcmd -s unix:/run/kamailio/kamailio_ctl" \
    VOICE_LIVE_DIR=/etc/kamailio/live \
    RTPENGINE_SOCK=udp:127.0.0.1:2223

USER kamailio
# Kamailio itself; compose.yaml starts the agent from the same image with its own command.
CMD ["kamailio", "-DD", "-E", "-A", "WITH_RTPENGINE", "-f", "/etc/kamailio/kamailio.cfg"]
