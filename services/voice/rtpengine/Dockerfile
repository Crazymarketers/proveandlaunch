# The media relay image: rtpengine in user space (no kernel module needed; the kernel forwarding module is a later
# speed-up once call volume needs it). Pinned to the version the rig tests (rig/test_rig.py).
FROM ubuntu:24.04

ARG RTPENGINE_VERSION=11.5.1.18-1ubuntu1.2

RUN apt-get update \
 && apt-get install -y --no-install-recommends rtpengine-daemon=${RTPENGINE_VERSION} \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --no-create-home rtp

USER rtp
# INTERFACE is "private!public" on a cloud server (rtpengine advertises the public address in SDP).
# The control port listens on localhost only: whoever can reach it can redirect audio.
CMD ["sh", "-c", "exec rtpengine --foreground --log-stderr --table=-1 --interface=\"$MEDIA_INTERFACE\" --listen-ng=127.0.0.1:2223 --port-min=\"${RTP_PORT_MIN:-30000}\" --port-max=\"${RTP_PORT_MAX:-40000}\" --delete-delay=30 --timeout=60 --silent-timeout=3600"]
