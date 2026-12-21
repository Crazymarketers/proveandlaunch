"""A tiny SIP caller for the rig: sends one INVITE from a chosen address and reports the final answer.

Why not SIPp for the calling side too: each rig test needs a different number, caller ID, header and expected answer,
and asserting on them from Python is far clearer than one SIPp scenario per case. The fake carriers and the app side
are real SIPp servers (see test_rig.py), so the edge is tested against a SIP stack we didn't write.
"""

from __future__ import annotations

import random
import socket
import time

SDP = (
    "v=0\r\no=- 1 1 IN IP4 {ip}\r\ns=-\r\nc=IN IP4 {ip}\r\nt=0 0\r\n"
    "m=audio {port} RTP/AVP 8 0\r\na=rtpmap:8 PCMA/8000\r\na=rtpmap:0 PCMU/8000\r\n"
)


def call(src_ip: str, dst: tuple[str, int], to_user: str, from_user: str, headers: dict[str, str] | None = None,
         timeout: float = 12.0, hangup: bool = True, to_tag: str | None = None, ruri_host: str | None = None) -> tuple[int, str]:
    """INVITEs sip:to_user@edge from src_ip; returns (final status code, reason). ACKs and, on 200, hangs up."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind((src_ip, 0))
    sock.settimeout(timeout)
    port = sock.getsockname()[1]
    callid = f"{random.getrandbits(64):x}@rig"
    branch = f"z9hG4bK{random.getrandbits(48):x}"
    ftag = f"{random.getrandbits(32):x}"
    body = SDP.format(ip=src_ip, port=40000 + port % 1000 * 2)
    extra = "".join(f"{k}: {v}\r\n" for k, v in (headers or {}).items())
    # to_tag and ruri_host forge an "in-call" request (the open-relay attack the edge must refuse).
    ruri = f"sip:{to_user}@{ruri_host or f'{dst[0]}:{dst[1]}'}"

    def via(b: str) -> str:
        return f"Via: SIP/2.0/UDP {src_ip}:{port};branch={b};rport\r\n"

    common = (f"From: <sip:{from_user}@{src_ip}>;tag={ftag}\r\nCall-ID: {callid}\r\nMax-Forwards: 70\r\n")
    invite = (f"INVITE {ruri} SIP/2.0\r\n" + via(branch) + common + f"To: <{ruri}>{';tag=' + to_tag if to_tag else ''}\r\nCSeq: 1 INVITE\r\n"
              f"Contact: <sip:rig@{src_ip}:{port}>\r\n{extra}Content-Type: application/sdp\r\n"
              f"Content-Length: {len(body)}\r\n\r\n{body}")
    sock.sendto(invite.encode(), dst)
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            data, _ = sock.recvfrom(65535)
        except socket.timeout:
            break
        msg = data.decode(errors="replace")
        first = msg.split("\r\n", 1)[0]
        if not first.startswith("SIP/2.0"):
            continue
        code = int(first.split()[1])
        reason = first.split(" ", 2)[2] if len(first.split(" ", 2)) > 2 else ""
        if code < 200:
            continue
        to_hdr = next((ln for ln in msg.split("\r\n") if ln.lower().startswith(("to:", "t:"))), "To: <x>")
        to_val = to_hdr.split(":", 1)[1].strip()
        if code >= 300:
            ack = (f"ACK {ruri} SIP/2.0\r\n" + via(branch) + common + f"To: {to_val}\r\nCSeq: 1 ACK\r\nContent-Length: 0\r\n\r\n")
            sock.sendto(ack.encode(), dst)
            sock.close()
            return code, reason
        # 2xx: ACK and BYE go to the callee's Contact along the recorded route (the edge), as new transactions.
        target = _contact(msg) or ruri
        ack = (f"ACK {target} SIP/2.0\r\n" + via(f"z9hG4bK{random.getrandbits(48):x}") + common + f"To: {to_val}\r\n"
               + _route(msg) + "CSeq: 1 ACK\r\nContent-Length: 0\r\n\r\n")
        sock.sendto(ack.encode(), dst)
        if hangup:
            time.sleep(0.2)
            bye = (f"BYE {target} SIP/2.0\r\n" + via(f"z9hG4bK{random.getrandbits(48):x}") + common + f"To: {to_val}\r\n"
                   + _route(msg) + "CSeq: 2 BYE\r\nContent-Length: 0\r\n\r\n")
            sock.sendto(bye.encode(), dst)
            try:
                sock.recvfrom(65535)
            except socket.timeout:
                pass
        sock.close()
        return code, reason
    sock.close()
    return 0, "timeout"


def _route(msg: str) -> str:
    """Route headers for in-dialog requests: the Record-Route set of the 200 OK, reversed (we are the caller)."""
    rr = [ln.split(":", 1)[1].strip() for ln in msg.split("\r\n") if ln.lower().startswith("record-route:")]
    flat = [x.strip() for r in rr for x in r.split(",")]
    return "".join(f"Route: {r}\r\n" for r in reversed(flat))


def _contact(msg: str) -> str | None:
    """The URI in the response's Contact header (the callee's own address for the rest of the call)."""
    for ln in msg.split("\r\n"):
        if ln.lower().startswith(("contact:", "m:")):
            v = ln.split(":", 1)[1].strip()
            return v[v.find("<") + 1:v.find(">")] if "<" in v else v.split(";")[0]
    return None
