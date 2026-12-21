"""The voice edge's test rig: a real Kamailio, loaded by the real config agent, against fake carriers (SIPp).

What it proves without a contract or a single paid minute (blueprint step 2):
- calls fail over from a refusing trunk to the next one, in the planned order;
- a business can only send its own numbers as caller ID, only to its countries, never to premium ranges, within its
  channels and calls per second;
- emergency numbers go through to the in-country telco even when the business is at its limits;
- strangers are refused, and a carrier can't pick the business for an incoming call by sending our header;
- the agent's reload changes routing on a running edge.

Needs `kamailio` and `sipp` (Ubuntu: apt install kamailio kamailio-extra-modules sip-tester). Skipped without them.
Run from services/voice: `python -I -m pytest rig -q` (as a user that may bind 127.0.0.x:5060-5070).
"""

from __future__ import annotations

import base64
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "agent")]
import agent as A  # noqa: E402
from sipcall import call  # noqa: E402

pytestmark = pytest.mark.skipif(not (shutil.which("kamailio") and shutil.which("sipp")), reason="kamailio and sipp not installed")

EDGE = ("127.0.0.1", 5060)
INTERNAL = "127.0.0.10"
A_IP, B_IP, EM_IP, APP_IP = "127.0.0.21", "127.0.0.22", "127.0.0.23", "127.0.0.30"
TA, TB, TE = ("aaaaaaaa-0000-4000-8000-00000000000" + c for c in "abe")
BIZ = "b1b1b1b1-0000-4000-8000-000000000001"
BIZ2 = "b2b2b2b2-0000-4000-8000-000000000002"
BIZ3 = "b3b3b3b3-0000-4000-8000-000000000003"
KEY = bytes(32)
RTPENGINE = shutil.which("rtpengine") is not None


def trunk(tid: str, ip: str, kind: str = "wholesale_az", countries=("ZZ",)) -> dict:
    return {"id": tid, "name": tid[-1], "kind": kind, "countries": list(countries), "auth": "ip", "username": None,
            "secret": None, "channels": 10, "codecs": ["PCMA"], "hosts": [{"host": ip, "port": 5060, "transport": "udp"}]}


def snapshot(routes=None, h="1") -> dict:
    return {
        "version": 1, "hash": h * 64, "generatedAt": "2026-12-21T00:00:00Z",
        "trunks": [trunk(TA, A_IP), trunk(TB, B_IP), trunk(TE, EM_IP, "direct_telco", ["NG"])],
        "routes": routes or {"234": [TA, TB], "44": [TB]},
        "countries": {"234": "NG", "44": "GB", "1": "US", "1876": "XX"},
        "premium": ["449", "4470", "1900"],
        "emergency": [{"country": "NG", "numbers": ["112", "199"], "trunks": [TE], "fallback": False},
                      {"country": "GB", "numbers": ["999", "112"], "trunks": [], "fallback": True}],
        "numbers": {"2348030000001": BIZ, "2348030000002": BIZ2, "447700900002": BIZ2, "2348030000003": BIZ3},
        "tenants": {
            BIZ: {"channels": 1, "cps": 1, "countries": ["GB", "NG"], "premiumBlocked": True},
            BIZ2: {"channels": 0, "cps": 5, "countries": ["GB", "NG", "US"], "premiumBlocked": False},
            BIZ3: {"channels": 5, "cps": 5, "countries": ["GB", "NG"], "premiumBlocked": True},
        },
    }


class Edge:
    def __init__(self, tmp: Path):
        self.tmp = tmp
        self.live = tmp / "live"
        self.ctl = f"unix:{tmp}/ctl.sock"
        self.procs: list[subprocess.Popen] = []
        self.traces: dict[str, Path] = {}
        self.agent = A.Agent(url="http://rig", token="t" * 40, key=KEY, live_dir=str(self.live),
                             settings=A.Settings(internal=[f"{INTERNAL}/32"], app_targets=[f"{APP_IP}:5060"]),
                             kamcmd=["kamcmd", "-s", self.ctl], allow_private=True)

    def start(self):
        # Tables first (Kamailio loads them at start-up), so the first write must not try to reload a Kamailio yet.
        self.agent.kamcmd = ["true"]
        self.agent.apply(snapshot())
        self.agent.kamcmd = ["kamcmd", "-s", self.ctl]
        for name, ip, scen in [("a", A_IP, "uas_503.xml"), ("b", B_IP, "uas_answer.xml"), ("e", EM_IP, "uas_answer.xml"), ("app", APP_IP, "uas_answer.xml")]:
            trace = self.tmp / f"{name}.log"
            self.traces[name] = trace
            self.procs.append(subprocess.Popen(
                ["sipp", "-sf", str(HERE / "scenarios" / scen), "-i", ip, "-p", "5060", "-mi", ip, "-nostdin",
                 "-trace_msg", "-message_file", str(trace), "-m", "1000"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, cwd=self.tmp))
        cfg = (HERE.parent / "kamailio" / "kamailio.cfg").read_text().replace(
            "!LIVE_DIR!/etc/kamailio/live!g", f"!LIVE_DIR!{self.live}!g")
        (self.tmp / "kamailio.cfg").write_text(cfg)
        env = {**os.environ, "SIP_LISTEN": f"udp:{EDGE[0]}:{EDGE[1]}", "SIP_ADVERTISE": f"{EDGE[0]}:{EDGE[1]}",
               "EMERG_COUNTRY": "NG", "CTL_SOCK": self.ctl}
        extra = []
        if RTPENGINE:
            # The media relay in user space (no kernel module), on a port range of its own. Its control port is not
            # the default 2223: installing the package starts a system rtpengine there, which would answer instead.
            self.procs.append(subprocess.Popen(
                ["rtpengine", "--interface=127.0.0.1", "--listen-ng=127.0.0.1:22239", "--foreground", "--table=-1",
                 "--port-min=30000", "--port-max=30100", f"--pidfile={self.tmp}/rtp.pid"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
            env["RTPENGINE_SOCK"] = "udp:127.0.0.1:22239"
            extra = ["-A", "WITH_RTPENGINE"]
        self.log = open(self.tmp / "kamailio.log", "w")
        self.procs.append(subprocess.Popen(["kamailio", "-DD", "-E", *extra, "-f", str(self.tmp / "kamailio.cfg"), "-w", str(self.tmp),
                                            "-P", str(self.tmp / "k.pid"),
                                            # Its own runtime dir: the default /var/run/kamailio may not exist or be writable.
                                            "-Y", str(self.tmp)], env=env, stdout=self.log, stderr=subprocess.STDOUT))
        time.sleep(2.5)
        if self.procs[-1].poll() is not None:
            raise RuntimeError("kamailio did not start:\n" + (self.tmp / "kamailio.log").read_text()[-3000:])

    def stop(self):
        for p in self.procs:
            p.terminate()
        for p in self.procs:
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()

    def got(self, name: str) -> str:
        """Everything that fake server has received so far."""
        p = self.traces[name]
        return p.read_text(errors="replace") if p.exists() else ""


@pytest.fixture(scope="module")
def edge(tmp_path_factory):
    e = Edge(tmp_path_factory.mktemp("edge"))
    try:
        e.start()
        yield e
    finally:
        e.stop()


def out(edge, to, frm, tenant=BIZ, src=INTERNAL, headers_extra=None, **kw):
    h = {**({"X-PL-Tenant": tenant} if tenant else {}), **(headers_extra or {})}
    return call(src, EDGE, to, frm, h or None, **kw)


def received_invites(edge, name, user):
    return edge.got(name).count(f"INVITE sip:{user}@")


def test_fails_over_from_a_refusing_trunk_to_the_next_and_strips_our_headers(edge):
    code, _ = out(edge, "+2348031110001", "+2348030000001")
    assert code == 200
    assert received_invites(edge, "a", "+2348031110001") == 1  # tried first (cheapest), said 503
    assert received_invites(edge, "b", "+2348031110001") == 1  # answered
    assert "X-PL-Tenant" not in edge.got("b")


def test_caller_id_must_be_a_number_the_business_holds(edge):
    assert out(edge, "+2348031110002", "+2348030000002") == (403, "Caller ID not allowed")
    assert out(edge, "+2348031110002", "+15551234567") == (403, "Caller ID not allowed")


def test_unknown_business_and_unknown_source_are_refused(edge):
    assert out(edge, "+2348031110003", "+2348030000001", tenant="b1b1b1b1-0000-4000-8000-0000000000ff") == (403, "Unknown account")
    assert out(edge, "+2348031110003", "+2348030000001", tenant="not-an-id") == (403, "Unknown account")
    assert out(edge, "+2348031110003", "+2348030000001", src="127.0.0.99") == (403, "Forbidden")


def test_countries_premium_and_routes(edge):
    assert out(edge, "+12125550100", "+2348030000001") == (403, "Country not allowed")
    assert out(edge, "+18765550100", "+447700900002", tenant=BIZ2) == (403, "Country not allowed")  # Jamaica, never served
    assert out(edge, "+33123456789", "+2348030000001") == (403, "Country not allowed")
    assert out(edge, "+449012345678", "+2348030000001") == (403, "Premium numbers blocked")
    assert out(edge, "+12125550100", "+447700900002", tenant=BIZ2) == (404, "No route")


def test_channel_limit(edge):
    time.sleep(1.1)  # the earlier tests' calls are outside this second's allowance
    first = out(edge, "+2348031110004", "+2348030000001", hangup=False)
    assert first == (200, "OK")
    time.sleep(1.1)  # past the one-call-a-second limit
    assert out(edge, "+2348031110005", "+2348030000001") == (503, "Channel limit reached")


def test_calls_per_second(edge):
    time.sleep(1.1)
    codes = [out(edge, "+449012345678", "+447700900002", tenant=BIZ2)[0] for _ in range(1)]
    # BIZ2 has 0 channels: every non-emergency call stops at the channel limit, after the cps check passed.
    assert codes == [503]
    time.sleep(1.1)
    results = [out(edge, "+2348031110006", "+2348030000002", tenant=BIZ2) for _ in range(7)]
    assert ("503", "Too many calls per second") in [(str(c), r) for c, r in results]


def test_emergency_goes_through_even_at_the_limits(edge):
    # BIZ2 has no channels left at all; 112 still reaches the in-country telco.
    code, _ = out(edge, "112", "+2348030000002", tenant=BIZ2)
    assert code == 200
    assert received_invites(edge, "e", "112") == 1
    # Without any business header (a broken app side) an emergency call still goes through.
    assert out(edge, "199", "+2348030000002", tenant=None)[0] == 200


def test_incoming_call_goes_to_the_app_with_the_owner_set_by_us(edge):
    code, _ = call(B_IP, EDGE, "+2348030000001", "+2348039999999", {"X-PL-Tenant": BIZ2})
    assert code == 200
    app = edge.got("app")
    assert f"X-PL-Tenant: {BIZ}" in app
    assert f"X-PL-Tenant: {BIZ2}" not in app


def test_incoming_unknown_number_and_bad_caller_id(edge):
    assert call(B_IP, EDGE, "+2348037777777", "+2348039999999") == (404, "Not Found")
    assert call(B_IP, EDGE, "+2348030000001", "not-a-number") == (403, "Invalid caller ID")
    assert call(B_IP, EDGE, "+2348030000001", "anonymous")[0] == 200


def test_a_stranger_cannot_use_the_edge_as_a_relay_with_a_forged_in_call_request(edge):
    # A To-tag makes it look like part of a call; the Route header asks us to forward it to a carrier.
    for src in ("127.0.0.98", B_IP, INTERNAL):
        code, _ = call(src, EDGE, "+2348031110099", "+2348030000001", {"Route": f"<sip:{EDGE[0]}:{EDGE[1]};lr>"},
                       to_tag="forged", ruri_host=f"{B_IP}:5060", timeout=3)
        assert code == 404, src
    assert "+2348031110099" not in edge.got("b")


def test_only_the_checked_caller_id_reaches_the_carrier(edge):
    time.sleep(1.1)
    code, _ = out(edge, "+2348031110007", "+2348030000003", tenant=BIZ3,
                  headers_extra={"P-Asserted-Identity": "<sip:+15550001111@x>", "Remote-Party-ID": "<sip:+15550002222@x>"})
    assert code == 200
    text = edge.got("b")
    block = text[text.index("INVITE sip:+2348031110007@"):]
    block = block[:block.index("\n\n")]
    assert "P-Asserted-Identity: <sip:+2348030000003@127.0.0.1>" in block
    assert "15550001111" not in block and "15550002222" not in block and "Remote-Party-ID" not in block


def test_emergency_with_a_number_we_dont_hold_goes_out_withheld(edge):
    code, _ = out(edge, "112", "+15551234567", tenant=BIZ2, headers_extra={"P-Asserted-Identity": "<sip:+15551234567@x>"})
    # The caller's own number gives no served country: the PoP's country (NG) applies.
    assert code == 200
    text = edge.got("e")
    last = text[text.rindex("INVITE sip:112@"):]
    last = last[:last.index("\n\n")]
    assert "anonymous@anonymous.invalid" in last and "15551234567" not in last


def test_emergency_without_any_route_is_answered_as_one_and_logged(edge):
    assert out(edge, "999", "+447700900002", tenant=BIZ2) == (503, "No emergency route")
    assert "emergency call with no route for GB" in (edge.tmp / "kamailio.log").read_text()


def test_the_agent_reloads_a_running_edge(edge):
    # Send UK calls to the emergency-capable telco instead, then check a UK call lands there.
    edge.agent.apply(snapshot(routes={"234": [TA, TB], "44": [TE]}, h="2"))
    time.sleep(0.5)
    assert out(edge, "+447700900123", "+2348030000003", tenant=BIZ3)[0] == 200
    assert received_invites(edge, "e", "+447700900123") == 1


@pytest.mark.skipif(not RTPENGINE, reason="rtpengine not installed")
def test_audio_goes_through_our_media_relay(edge):
    # The carrier must see our relay's address and port in the offer, never the caller's own address.
    code, _ = out(edge, "+447700900124", "+2348030000003", tenant=BIZ3)
    assert code == 200
    text = edge.got("e")  # UK calls go to this trunk since the reload test
    block = text[text.index("INVITE sip:+447700900124@"):]
    sdp = block[block.index("v=0"):block.index("a=rtpmap")]
    assert "c=IN IP4 127.0.0.1" in sdp
    port = int(sdp.split("m=audio ", 1)[1].split()[0])
    assert 30000 <= port <= 30100
