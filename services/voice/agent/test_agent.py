"""Tests for the config agent: strict checks, the DNS re-check, password handling, rendered tables, the shrink guard.

Run with `python -I -m pytest -q` from services/voice/agent. No network or Kamailio needed: the resolver and kamcmd
are replaced; the rig (../rig) tests the same files against a real Kamailio.
"""

import base64
import json
import os
import stat

import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

import agent as A

KEY = bytes([7]) * 32
T1 = "11111111-1111-4111-8111-111111111111"
T2 = "22222222-2222-4222-8222-222222222222"
BIZ = "33333333-3333-4333-8333-333333333333"


def seal(plain: str, trunk: str, key: bytes = KEY) -> str:
    """Same format as encryptForEdge in products/voice/voice/netconfig.ts."""
    iv = os.urandom(12)
    out = AESGCM(key).encrypt(iv, plain.encode(), f"voice.edge:{trunk}".encode())
    b = lambda x: base64.urlsafe_b64encode(x).decode().rstrip("=")  # noqa: E731
    return ".".join(["v1", b(iv), b(out[:-16]), b(out[-16:])])


def snapshot(**over) -> dict:
    cfg = {
        "version": 1, "hash": "a" * 64, "generatedAt": "2026-12-21T00:00:00Z",
        "trunks": [
            {"id": T1, "name": "telco", "kind": "direct_telco", "countries": ["NG"], "auth": "digest", "username": "pal",
             "secret": seal("p:ss\nword", T1), "channels": 10, "codecs": ["PCMA"],
             "hosts": [{"host": "196.1.0.10", "port": 5070, "transport": "udp"}]},
            {"id": T2, "name": "az", "kind": "wholesale_az", "countries": ["ZZ"], "auth": "ip", "username": None, "secret": None,
             "channels": 10, "codecs": ["PCMA"], "hosts": [{"host": "sip.carrier.example", "port": 5060, "transport": "udp"}]},
        ],
        "routes": {"234": [T2, T1], "234803": [T1, T2]},
        "countries": {"234": "NG", "44": "GB", "1": "US", "1876": "XX"},
        "premium": ["449", "1900"],
        "emergency": [{"country": "NG", "numbers": ["112", "199"], "trunks": [T1], "fallback": False}, {"country": "US", "numbers": ["911"], "trunks": [], "fallback": True}],
        "numbers": {"2348031234567": BIZ},
        "tenants": {BIZ: {"channels": 2, "cps": 1, "countries": ["NG"], "premiumBlocked": True}},
    }
    cfg.update(over)
    return cfg


def public_dns(host, port):
    return {"sip.carrier.example": ["41.203.64.50"], "rebind.example": ["10.0.0.5"], "meta.example": ["169.254.169.254"]}[host]


subprocess_ok = type("R", (), {"stdout": "Ok.\n", "stderr": "", "returncode": 0})()
SETTINGS = A.Settings(internal=["10.0.1.0/24"], app_targets=["10.0.2.5:5060"])


class TestValidate:
    def test_accepts_a_good_snapshot(self):
        A.validate(snapshot())

    @pytest.mark.parametrize("over", [
        {"version": 2},
        {"routes": {"234": ["44444444-4444-4444-8444-444444444444"]}},
        {"routes": {"23x": []}},
        {"routes": {"234": [T1, T2, T1, T2]}},
        {"numbers": {"0803": BIZ}},
        {"tenants": {BIZ: {"channels": -1, "cps": 1, "countries": [], "premiumBlocked": True}}},
        {"emergency": [{"country": "NG", "numbers": ["11a"], "trunks": [], "fallback": True}]},
        {"countries": {"234": "Nigeria"}},
    ])
    def test_refuses_anything_odd(self, over):
        with pytest.raises(A.ConfigError):
            A.validate(snapshot(**over))

    def test_refuses_a_host_with_sip_syntax_in_it(self):
        cfg = snapshot()
        cfg["trunks"][0]["hosts"][0]["host"] = "1.2.3.4;transport=tcp"
        with pytest.raises(A.ConfigError):
            A.validate(cfg)

    def test_refuses_a_username_that_could_break_the_table(self):
        cfg = snapshot()
        cfg["trunks"][0]["username"] = "a:b"
        with pytest.raises(A.ConfigError):
            A.validate(cfg)


class TestAddresses:
    @pytest.mark.parametrize("ip", ["10.0.0.1", "127.0.0.1", "169.254.169.254", "192.168.1.1", "172.16.0.1", "100.64.0.1",
                                    "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "0.0.0.0", "224.0.0.1"])
    def test_forbidden(self, ip):
        assert A.is_forbidden_ip(ip)

    @pytest.mark.parametrize("ip", ["196.1.0.10", "41.203.64.50", "2001:4860::1"])
    def test_public(self, ip):
        assert not A.is_forbidden_ip(ip)

    def test_documentation_ranges_are_refused_too(self):
        # Python counts 192.0.2.0/24, 198.51.100.0/24 and 203.0.113.0/24 as private: no carrier lives there.
        assert A.is_forbidden_ip("203.0.113.5")

    def test_a_host_name_that_now_resolves_inside_our_network_is_dropped(self):
        cfg = snapshot()
        cfg["trunks"][1]["hosts"] = [{"host": "rebind.example", "port": 5060, "transport": "udp"},
                                     {"host": "meta.example", "port": 5060, "transport": "udp"}]
        r = A.resolve_trunks(cfg["trunks"], public_dns, allow_private=False)
        assert r.addrs[T2] == []
        assert [d["reason"] for d in r.dropped] == ["private address", "private address"]

    def test_dns_failure_drops_only_that_host(self):
        def broken(host, port):
            raise OSError("no such host")
        r = A.resolve_trunks(snapshot()["trunks"], broken, allow_private=False)
        assert r.addrs[T1] == [("196.1.0.10", 5070, "udp")]
        assert r.addrs[T2] == []
        assert r.dropped == [{"trunk": T2, "reason": "dns"}]


class TestSecrets:
    def test_opens_what_the_app_sealed(self):
        assert A.open_secret(seal("pw", T1), T1, KEY) == "pw"

    def test_a_password_moved_to_another_trunk_does_not_open(self):
        with pytest.raises(A.ConfigError):
            A.open_secret(seal("pw", T1), T2, KEY)

    def test_a_wrong_key_does_not_open(self):
        with pytest.raises(A.ConfigError):
            A.open_secret(seal("pw", T1, bytes(32)), T1, KEY)


class TestRender:
    def files(self, cfg=None, resolver=public_dns):
        cfg = cfg or snapshot()
        return A.render(cfg, A.resolve_trunks(cfg["trunks"], resolver, False), KEY, SETTINGS)

    def test_dispatcher_has_ip_addresses_only_and_the_app_set(self):
        d = self.files()["dispatcher.list"]
        assert f"1 sip:196.1.0.10:5070;transport=udp 0 0 duid={T1}" in d
        assert f"2 sip:41.203.64.50:5060;transport=udp 0 0 duid={T2}" in d
        assert "900 sip:10.0.2.5:5060 0 0 duid=app" in d
        assert "carrier.example" not in d

    def test_routes_name_dispatcher_sets_in_order(self):
        v = self.files()["vroutes"]
        assert "234:0:0:2,1:0" in v and "234803:0:0:1,2:0" in v

    def test_a_trunk_with_no_usable_address_drops_out_of_every_route(self):
        def only_telco(host, port):
            return ["10.9.9.9"]
        f = self.files(resolver=only_telco)
        assert "234:0:0:1:0" in f["vroutes"]
        assert "duid=" + T2 not in f["dispatcher.list"]

    def test_tenants_numbers_emergency_premium(self):
        f = self.files()
        assert f"{BIZ}:0:0:2|1|1|NG:0" in f["vtenants"]
        assert f"2348031234567:0:0:{BIZ}:0" in f["vnumbers"]
        assert "NG\\:112:0:0:1:0" in f["vemerg"] and "NG\\:199" in f["vemerg"]
        assert "US\\:911:0:0:none:0" in f["vemerg"]  # no trunk at all: still marked as an emergency number
        assert "449:0:0:1:0" in f["vpremium"]
        assert "1876:0:0:XX:0" in f["vcountry"]

    def test_password_is_escaped_for_the_table_and_only_in_vauth(self):
        f = self.files()
        assert "1\\:p:0:0:p\\:ss\\nword:0" in f["vauth"]
        assert "1\\:u:0:0:pal:0" in f["vauth"]
        for name, text in f.items():
            if name != "vauth":
                assert "ss\\nword" not in text and "p:ss" not in text

    def test_internal_networks_go_to_the_address_table(self):
        assert "1:1:10.0.1.0:24:0:internal" in self.files()["address"]


class TestWriteAndReload:
    def test_writes_atomically_only_what_changed_and_keeps_passwords_private(self, tmp_path):
        files = {"vroutes": "a", "vauth": "secret"}
        assert sorted(A.write_files(str(tmp_path), files)) == ["vauth", "vroutes"]
        assert A.write_files(str(tmp_path), files) == []
        assert stat.S_IMODE(os.stat(tmp_path / "vauth").st_mode) == 0o600
        assert A.reload_commands(["vroutes", "dispatcher.list", "address", "status.json"]) == [
            ["htable.reload", "vroutes"], ["dispatcher.reload"], ["permissions.addressReload"]]

    def make(self, tmp_path):
        ag = A.Agent(url="https://x", token="t" * 40, key=KEY, live_dir=str(tmp_path), settings=SETTINGS,
                     kamcmd=["true"], resolver=public_dns)
        return ag

    def test_apply_and_the_shrink_guard(self, tmp_path, monkeypatch):
        ran = []
        monkeypatch.setattr(A.subprocess, "run", lambda cmd, **k: ran.append(cmd) or subprocess_ok)
        ag = self.make(tmp_path)
        big = {str(200 + i): [T1] for i in range(200)}
        ag.apply(snapshot(routes=big))
        assert ["true", "dispatcher.reload"] in ran
        status = json.loads((tmp_path / "status.json").read_text())
        assert status["routes"] == 200 and status["dropped"] == []
        with pytest.raises(A.ConfigError, match="routes would drop"):
            ag.apply(snapshot(routes={"234": [T1]}))
        # Nothing was rewritten by the refused snapshot.
        assert (tmp_path / "vroutes").read_text().count("\n") == 201
        ag.allow_shrink = True
        ag.apply(snapshot(routes={"234": [T1]}))

    def test_a_bad_snapshot_leaves_the_files_alone(self, tmp_path, monkeypatch):
        monkeypatch.setattr(A.subprocess, "run", lambda cmd, **k: subprocess_ok)
        ag = self.make(tmp_path)
        ag.apply(snapshot())
        before = (tmp_path / "vroutes").read_text()
        monkeypatch.setattr(ag, "fetch", lambda: snapshot(version=9))
        ag.once()
        assert (tmp_path / "vroutes").read_text() == before


class TestEnv:
    base = {"VOICE_CONFIG_KEY": base64.b64encode(KEY).decode(), "VOICE_CONFIG_TOKEN": "t" * 40, "VOICE_CONFIG_URL": "https://app/api/voice/network-config"}

    def test_needs_its_secrets_and_https(self):
        with pytest.raises(SystemExit):
            A.from_env({**self.base, "VOICE_CONFIG_TOKEN": "short"})
        with pytest.raises(SystemExit):
            A.from_env({**self.base, "VOICE_CONFIG_URL": "http://app"})

    def test_private_trunks_only_in_the_test_rig(self):
        assert not A.from_env({**self.base, "VOICE_ALLOW_PRIVATE_TRUNKS": "1"}).allow_private
        assert A.from_env({**self.base, "VOICE_ALLOW_PRIVATE_TRUNKS": "1", "VOICE_ENV": "test"}).allow_private

    def test_refuses_bad_networks_and_targets(self):
        with pytest.raises(SystemExit):
            A.from_env({**self.base, "VOICE_INTERNAL_CIDRS": "not-a-net"})
        with pytest.raises(SystemExit):
            A.from_env({**self.base, "VOICE_APP_TARGETS": "host;x=1:5060"})


class TestReloadAnswers:
    def agent(self, tmp_path):
        return A.Agent(url="https://x", token="t" * 40, key=KEY, live_dir=str(tmp_path), settings=SETTINGS, kamcmd=["kamcmd"], resolver=public_dns)

    def test_an_error_answer_from_kamailio_refuses_the_snapshot(self, tmp_path, monkeypatch):
        monkeypatch.setattr(A.subprocess, "run", lambda cmd, **k: type("R", (), {"stdout": "error: 500 - reload failed", "stderr": "", "returncode": 0})())
        with pytest.raises(A.ConfigError, match="reload refused"):
            self.agent(tmp_path).apply(snapshot())

    def test_kamailio_not_started_yet_is_fine_and_recorded(self, tmp_path, monkeypatch):
        monkeypatch.setattr(A.subprocess, "run", lambda cmd, **k: type("R", (), {"stdout": "", "stderr": "ERROR: connect_unix_sock: connect(...)", "returncode": 255})())
        self.agent(tmp_path).apply(snapshot())
        assert json.loads((tmp_path / "status.json").read_text())["reloaded"] is False


class TestReviewFixes:
    def test_limits_are_shared_between_edges(self):
        s = A.Settings(internal=[], app_targets=[], edge_count=2)
        cfg = snapshot(tenants={BIZ: {"channels": 5, "cps": 1, "countries": ["NG"], "premiumBlocked": False}})
        f = A.render(cfg, A.resolve_trunks(cfg["trunks"], public_dns, False), KEY, s)
        assert f"{BIZ}:0:0:3|1|0|NG:0" in f["vtenants"]

    def test_status_flags_missing_and_fallback_emergency_routes(self, tmp_path, monkeypatch, capsys):
        monkeypatch.setattr(A.subprocess, "run", lambda cmd, **k: subprocess_ok)
        ag = A.Agent(url="https://x", token="t" * 40, key=KEY, live_dir=str(tmp_path), settings=SETTINGS, kamcmd=["true"], resolver=public_dns)
        ag.apply(snapshot())
        st = json.loads((tmp_path / "status.json").read_text())
        assert st["emergency_missing"] == ["US"] and st["emergency_fallback"] == ["US"]
        assert "no route for emergency calls" in capsys.readouterr().out

    def test_never_follows_a_redirect(self):
        import io
        h = A._NoRedirect()
        req = A.urllib.request.Request("https://app/api/voice/network-config", headers={"authorization": "Bearer x"})
        with pytest.raises(A.urllib.error.HTTPError):
            h.redirect_request(req, io.BytesIO(), 302, "Found", {}, "https://evil.example/")

    def test_edge_count_from_env(self):
        base = {"VOICE_CONFIG_KEY": base64.b64encode(KEY).decode(), "VOICE_CONFIG_TOKEN": "t" * 40, "VOICE_CONFIG_URL": "https://app/x"}
        assert A.from_env({**base, "VOICE_EDGE_COUNT": "2"}).settings.edge_count == 2
        with pytest.raises(SystemExit):
            A.from_env({**base, "VOICE_EDGE_COUNT": "0"})
