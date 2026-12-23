"""The SIP edge's config agent: pulls the network config from the app and turns it into the files Kamailio loads.

Why it exists: Kamailio must route calls without touching the database (see kamailio/kamailio.cfg). Every minute this
agent fetches the snapshot from `/api/voice/network-config`, checks every field, resolves each trunk's host names
itself, writes Kamailio's tables atomically and asks Kamailio to reload them. If the app is down or sends something
odd, the edge keeps the last good tables and calls keep flowing.

Security choices, each on purpose:
- Trunk host names are resolved HERE, and only the resulting IP addresses are written. Kamailio never looks up a name
  at call time, so a carrier's DNS can't be changed to point our calls (and their audio and passwords) into our own
  network after the console checked the name (DNS rebinding). Addresses inside our network, loopback, link-local and
  cloud metadata are dropped every time, not just when the trunk was saved.
- Trunk passwords arrive encrypted with VOICE_CONFIG_KEY (AES-256-GCM, bound to the trunk id) and are written only to
  vauth (file mode 0600). They are never logged.
- A snapshot that would remove more than half of the routes is refused unless VOICE_ALLOW_SHRINK=1: a bad deploy or a
  half-loaded table must not take the network down.
- Logs are JSON lines with counts and ids, never phone numbers or passwords.

Standard library only, plus `cryptography` for AES-GCM.
"""

from __future__ import annotations

import base64
import ipaddress
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Callable, Iterable

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

CONFIG_VERSION = 1
"""The snapshot shape this agent understands; any other version is refused (app/api/voice/network-config)."""

APP_SET = 900
"""Dispatcher set for our app side (incoming calls go there). Trunk sets are 1..899."""

MAX_TRUNKS = 899
MAX_BODY = 64 * 1024 * 1024
"""A full A–Z route table is a few MB; anything this big is not a real snapshot."""

TABLES = ("vroutes", "vcountry", "vpremium", "vemerg", "vnumbers", "vtenants", "vauth")
"""htable tables in kamailio.cfg, loaded from db_text files of the same name."""

HTABLE_HEADER = "id(int,auto) key_name(string) key_type(int) value_type(int) key_value(string) expires(int)\n"
VERSION_FILE = "id(int,auto) table_name(string) table_version(int)\n0:address:6\n"
ADDRESS_HEADER = "id(int,auto) grp(int) ip_addr(string) mask(int) port(int) tag(string,null)\n"

UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
DIGITS = re.compile(r"^[0-9]{1,15}$")
NUMBER = re.compile(r"^[1-9][0-9]{5,14}$")
COUNTRY = re.compile(r"^([A-Z]{2})$")
HOSTNAME = re.compile(r"^[a-z0-9.\-:]{1,253}$")
USERNAME = re.compile(r"^[A-Za-z0-9._@+-]{1,120}$")
EMERGENCY = re.compile(r"^[0-9]{3}$")


class ConfigError(ValueError):
    """The snapshot failed a check; the edge keeps its current tables."""


def log(msg: str, **fields: object) -> None:
    """One JSON line on stdout (Twelve-Factor logs). Callers pass counts and ids only."""
    print(json.dumps({"ts": round(time.time(), 3), "msg": msg, **fields}, sort_keys=True), flush=True)


# ---------------------------------------------------------------- checks


def _need(cond: bool, what: str) -> None:
    if not cond:
        raise ConfigError(what)


def validate(cfg: object) -> dict:
    """Checks every field the edge uses. Anything unexpected refuses the whole snapshot (no partial loads)."""
    _need(isinstance(cfg, dict), "snapshot is not an object")
    assert isinstance(cfg, dict)
    _need(cfg.get("version") == CONFIG_VERSION, f"unknown version {cfg.get('version')!r}")
    _need(isinstance(cfg.get("hash"), str) and re.fullmatch(r"[0-9a-f]{64}", cfg["hash"]) is not None, "bad hash")
    trunks = cfg.get("trunks")
    _need(isinstance(trunks, list) and len(trunks) <= MAX_TRUNKS, "bad trunks")
    ids = set()
    for t in trunks:
        _need(isinstance(t, dict) and isinstance(t.get("id"), str) and UUID.match(t["id"]) is not None, "bad trunk id")
        _need(t["id"] not in ids, "duplicate trunk")
        ids.add(t["id"])
        _need(t.get("auth") in ("ip", "digest"), "bad trunk auth")
        _need(t.get("username") is None or (isinstance(t["username"], str) and USERNAME.match(t["username"]) is not None), "bad username")
        _need(t.get("secret") is None or (isinstance(t["secret"], str) and len(t["secret"]) <= 4000), "bad secret")
        _need(isinstance(t.get("countries"), list) and all(isinstance(c, str) and (COUNTRY.match(c) or c == "ZZ") for c in t["countries"]), "bad trunk countries")
        hosts = t.get("hosts")
        _need(isinstance(hosts, list) and len(hosts) <= 20, "bad hosts")
        for h in hosts:
            _need(isinstance(h, dict) and isinstance(h.get("host"), str) and HOSTNAME.match(h["host"]) is not None, "bad host")
            _need(isinstance(h.get("port"), int) and 1 <= h["port"] <= 65535, "bad port")
            _need(h.get("transport") in ("udp", "tcp", "tls"), "bad transport")
    routes = cfg.get("routes")
    _need(isinstance(routes, dict), "bad routes")
    for p, plan in routes.items():
        _need(DIGITS.match(p) is not None, "bad route prefix")
        _need(isinstance(plan, list) and len(plan) <= 3 and all(x in ids for x in plan), "route names an unknown trunk")
    for name in ("countries",):
        tbl = cfg.get(name)
        _need(isinstance(tbl, dict) and all(DIGITS.match(k) and isinstance(v, str) and re.fullmatch(r"[A-Z]{2}", v) for k, v in tbl.items()), f"bad {name}")
    _need(isinstance(cfg.get("premium"), list) and all(isinstance(p, str) and DIGITS.match(p) for p in cfg["premium"]), "bad premium")
    emerg = cfg.get("emergency")
    _need(isinstance(emerg, list), "bad emergency")
    for e in emerg:
        _need(isinstance(e, dict) and isinstance(e.get("country"), str) and COUNTRY.match(e["country"]) is not None, "bad emergency country")
        _need(isinstance(e.get("numbers"), list) and all(isinstance(n, str) and EMERGENCY.match(n) for n in e["numbers"]), "bad emergency number")
        _need(isinstance(e.get("trunks"), list) and all(x in ids for x in e["trunks"]), "emergency names an unknown trunk")
        _need(isinstance(e.get("fallback"), bool), "bad emergency fallback flag")
    nums = cfg.get("numbers")
    _need(isinstance(nums, dict) and all(NUMBER.match(k) and isinstance(v, str) and UUID.match(v) for k, v in nums.items()), "bad numbers")
    tenants = cfg.get("tenants")
    _need(isinstance(tenants, dict), "bad tenants")
    for k, v in tenants.items():
        _need(UUID.match(k) is not None and isinstance(v, dict), "bad tenant")
        _need(isinstance(v.get("channels"), int) and 0 <= v["channels"] <= 100000, "bad channels")
        _need(isinstance(v.get("cps"), int) and 0 <= v["cps"] <= 1000, "bad cps")
        _need(isinstance(v.get("premiumBlocked"), bool), "bad premium flag")
        _need(isinstance(v.get("countries"), list) and all(isinstance(c, str) and COUNTRY.match(c) for c in v["countries"]), "bad tenant countries")
    return cfg


# ---------------------------------------------------------------- addresses


def is_forbidden_ip(ip: str) -> bool:
    """True for any address a trunk must never point at: our own network, loopback, link-local (cloud metadata), etc."""
    a = ipaddress.ip_address(ip)
    if isinstance(a, ipaddress.IPv6Address) and a.ipv4_mapped is not None:
        a = a.ipv4_mapped
    shared = ipaddress.ip_network("100.64.0.0/10")  # carrier-grade NAT, not covered by is_private
    return (
        a.is_private or a.is_loopback or a.is_link_local or a.is_multicast or a.is_reserved
        or a.is_unspecified or (a.version == 4 and a in shared)
    )


Resolver = Callable[[str, int], list[str]]


def system_resolver(host: str, port: int) -> list[str]:
    """IP addresses for a host name from the system resolver (A and AAAA), in a stable order."""
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_DGRAM)
    return sorted({i[4][0] for i in infos})


@dataclass
class Resolved:
    """A trunk's usable addresses after the DNS check, and what was dropped (for the log and the status file)."""

    addrs: dict[str, list[tuple[str, int, str]]] = field(default_factory=dict)
    dropped: list[dict] = field(default_factory=list)


def resolve_trunks(trunks: Iterable[dict], resolver: Resolver, allow_private: bool) -> Resolved:
    """Resolves every trunk host now and keeps only public addresses. A trunk with none left carries no calls."""
    out = Resolved()
    for t in trunks:
        keep: list[tuple[str, int, str]] = []
        for h in t["hosts"]:
            try:
                ips = [h["host"]] if _is_ip(h["host"]) else resolver(h["host"], h["port"])
            except OSError:
                out.dropped.append({"trunk": t["id"], "reason": "dns"})
                continue
            for ip in ips:
                if is_forbidden_ip(ip) and not allow_private:
                    out.dropped.append({"trunk": t["id"], "reason": "private address"})
                    continue
                keep.append((ip, h["port"], h["transport"]))
        out.addrs[t["id"]] = sorted(set(keep))
    return out


def _is_ip(s: str) -> bool:
    try:
        ipaddress.ip_address(s)
        return True
    except ValueError:
        return False


# ---------------------------------------------------------------- secrets


def open_secret(enc: str, trunk_id: str, key: bytes) -> str:
    """Decrypts a trunk password made by encryptForEdge in products/voice/voice/netconfig.ts (v1.iv.ct.tag, base64url)."""
    parts = enc.split(".")
    if len(parts) != 4 or parts[0] != "v1":
        raise ConfigError("bad secret format")

    def b64(s: str) -> bytes:
        return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))

    iv, ct, tag = b64(parts[1]), b64(parts[2]), b64(parts[3])
    try:
        return AESGCM(key).decrypt(iv, ct + tag, f"voice.edge:{trunk_id}".encode()).decode()
    except Exception as e:  # cryptography raises InvalidTag; never echo the value
        raise ConfigError("secret did not decrypt") from e


# ---------------------------------------------------------------- rendering


def dbtext_escape(s: str) -> str:
    """db_text separates columns with ':'; backslash-escape it, the backslash itself and line breaks."""
    return s.replace("\\", "\\\\").replace(":", "\\:").replace("\n", "\\n").replace("\r", "\\r")


def htable_file(rows: Iterable[tuple[str, str]]) -> str:
    """A db_text table htable can load: string keys and string values that never expire."""
    lines = [HTABLE_HEADER]
    for i, (k, v) in enumerate(sorted(rows), start=1):
        lines.append(f"{i}:{dbtext_escape(k)}:0:0:{dbtext_escape(v)}:0\n")
    return "".join(lines)


@dataclass
class Settings:
    """Per-PoP settings from the environment (see deploy/pops/*.env.example)."""

    internal: list[str]
    """Networks of our app side allowed to send calls out (CIDR)."""
    app_targets: list[str]
    """Where incoming calls go, as host:port (our app side; the SIPp UAS in the rig)."""
    edge_count: int = 1
    """How many edge servers share the traffic. Each Kamailio counts calls on its own, so each gets 1/N of a business's
    channels and calls per second (rounded up); otherwise N edges would allow N times the limit (security review S-411)."""


def render(cfg: dict, resolved: Resolved, key: bytes, s: Settings) -> dict[str, str]:
    """Builds every file Kamailio loads. Pure, so it is tested without a network or a Kamailio."""
    setid = {}
    ds_lines = ["# setid destination flags priority attrs (written by the config agent; do not edit)\n"]
    for i, t in enumerate(sorted(cfg["trunks"], key=lambda t: t["id"]), start=1):
        if not resolved.addrs.get(t["id"]):
            continue
        setid[t["id"]] = i
        for ip, port, transport in resolved.addrs[t["id"]]:
            host = f"[{ip}]" if ":" in ip else ip
            ds_lines.append(f"{i} sip:{host}:{port};transport={transport} 0 0 duid={t['id']}\n")
    for target in s.app_targets:
        ds_lines.append(f"{APP_SET} sip:{target} 0 0 duid=app\n")

    def plan(ids: list[str]) -> str:
        return ",".join(str(setid[x]) for x in ids if x in setid)

    routes = [(p, plan(ids)) for p, ids in cfg["routes"].items()]
    auth = []
    for t in cfg["trunks"]:
        if t["id"] in setid and t["auth"] == "digest" and t.get("username") and t.get("secret"):
            auth.append((f"{setid[t['id']]}:u", t["username"]))
            auth.append((f"{setid[t['id']]}:p", open_secret(t["secret"], t["id"], key)))
    # Every emergency number gets a row, even with no trunk ("none"): the edge then answers it as an emergency it
    # can't carry and logs an error, instead of treating 112 as an ordinary (unroutable) number.
    emerg = []
    for e in cfg["emergency"]:
        sets = plan(e["trunks"]) or "none"
        emerg.extend((f"{e['country']}:{n}", sets) for n in e["numbers"])

    def share(n: int) -> int:
        return -(-n // s.edge_count)  # ceiling division: a limit of 1 stays 1 on every edge

    tenants = [
        (k, f"{share(v['channels'])}|{share(v['cps'])}|{1 if v['premiumBlocked'] else 0}|{','.join(v['countries'])}")
        for k, v in cfg["tenants"].items()
    ]
    address = [ADDRESS_HEADER]
    for i, net in enumerate(s.internal, start=1):
        n = ipaddress.ip_network(net, strict=False)
        address.append(f"{i}:1:{dbtext_escape(str(n.network_address))}:{n.prefixlen}:0:internal\n")
    return {
        "dispatcher.list": "".join(ds_lines),
        "vroutes": htable_file(routes),
        "vcountry": htable_file(cfg["countries"].items()),
        "vpremium": htable_file((p, "1") for p in cfg["premium"]),
        "vemerg": htable_file(emerg),
        "vnumbers": htable_file(cfg["numbers"].items()),
        "vtenants": htable_file(tenants),
        "vauth": htable_file(auth),
        "address": "".join(address),
        # db_text checks each table's schema version before loading it; 6 is the permissions address table's.
        "version": VERSION_FILE,
    }


def write_files(live_dir: str, files: dict[str, str]) -> list[str]:
    """Writes changed files atomically (temp file + rename) and returns the names that changed. vauth is 0600."""
    changed = []
    os.makedirs(live_dir, exist_ok=True)
    for name, text in files.items():
        path = os.path.join(live_dir, name)
        try:
            with open(path, encoding="utf-8") as f:
                if f.read() == text:
                    continue
        except FileNotFoundError:
            pass
        fd, tmp = tempfile.mkstemp(dir=live_dir, prefix=f".{name}.")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(tmp, 0o600 if name == "vauth" else 0o640)
        os.replace(tmp, path)
        changed.append(name)
    return changed


def reload_commands(changed: Iterable[str]) -> list[list[str]]:
    """The kamcmd calls that make Kamailio pick up the changed files."""
    cmds = []
    for name in changed:
        if name == "dispatcher.list":
            cmds.append(["dispatcher.reload"])
        elif name == "address":
            cmds.append(["permissions.addressReload"])
        elif name in TABLES:
            cmds.append(["htable.reload", name])
    return cmds


# ---------------------------------------------------------------- the loop


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuses every redirect, so the bearer token only ever goes to VOICE_CONFIG_URL itself."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D102 - stdlib hook
        raise urllib.error.HTTPError(req.full_url, code, "redirect refused", headers, fp)


_OPENER = urllib.request.build_opener(_NoRedirect)


def _rows(table: str) -> list[tuple[str, str]]:
    """Key and value of each row of an htable file render() wrote (keys and values unescaped)."""
    out = []
    for line in table.splitlines()[1:]:
        parts = re.split(r"(?<!\\):", line)
        if len(parts) == 6:
            out.append((parts[1].replace("\\:", ":"), parts[4].replace("\\:", ":")))
    return out


@dataclass
class Agent:
    url: str
    token: str
    key: bytes
    live_dir: str
    settings: Settings
    kamcmd: list[str]
    resolver: Resolver = system_resolver
    allow_private: bool = False
    allow_shrink: bool = False
    etag: str | None = None
    route_count: int | None = None

    def fetch(self) -> dict | None:
        """GETs the snapshot; None when unchanged (304). Never follows a redirect: it would carry the token elsewhere."""
        req = urllib.request.Request(self.url, headers={"authorization": f"Bearer {self.token}", "accept": "application/json"})
        if self.etag:
            req.add_header("if-none-match", self.etag)
        try:
            with _OPENER.open(req, timeout=20) as r:
                body = r.read(MAX_BODY + 1)
                if len(body) > MAX_BODY:
                    raise ConfigError("snapshot too large")
                self._next_etag = r.headers.get("etag")
                return json.loads(body)
        except urllib.error.HTTPError as e:
            if e.code == 304:
                return None
            raise

    def apply(self, cfg: dict) -> list[str]:
        """Checks, renders, writes and reloads one snapshot. Raises ConfigError and leaves the files alone on a bad one."""
        validate(cfg)
        n = len(cfg["routes"])
        current = self.route_count if self.route_count is not None else self._count_routes_on_disk()
        if current is not None and current >= 100 and n < current // 2 and not self.allow_shrink:
            raise ConfigError(f"refused: routes would drop from {current} to {n} (set VOICE_ALLOW_SHRINK=1 if meant)")
        resolved = resolve_trunks(cfg["trunks"], self.resolver, self.allow_private)
        files = render(cfg, resolved, self.key, self.settings)
        changed = write_files(self.live_dir, files)
        running = True
        for cmd in reload_commands(changed):
            r = subprocess.run([*self.kamcmd, *cmd], capture_output=True, timeout=30, text=True)
            said = (r.stdout + r.stderr).strip()
            if r.returncode != 0 and "connect" in said:
                # Kamailio isn't up yet (first start of a PoP): it reads these files when it starts.
                running = False
                break
            # kamcmd exits 0 even when Kamailio answers with an error, so read what it says.
            if r.returncode != 0 or said.startswith("error"):
                raise ConfigError(f"reload refused: {' '.join(cmd)}")
        self.route_count = n
        no_emergency = sorted({k.split(":")[0] for k, v in _rows(files["vemerg"]) if v == "none"})
        fallback = sorted(e["country"] for e in cfg["emergency"] if e["fallback"])
        status = {"hash": cfg["hash"], "routes": n, "trunks": len(resolved.addrs), "dropped": resolved.dropped,
                  "reloaded": running, "emergency_missing": no_emergency, "emergency_fallback": fallback, "at": int(time.time())}
        for c in no_emergency:
            log("ERROR: no route for emergency calls", level="error", country=c)
        for c in fallback:
            log("emergency calls use the ordinary route plan (no in-country telco or partner yet)", level="warn", country=c)
        write_files(self.live_dir, {"status.json": json.dumps(status, sort_keys=True)})
        log("applied", hash=cfg["hash"][:12], routes=n, changed=changed, dropped=len(resolved.dropped))
        for d in resolved.dropped:
            log("trunk address dropped", trunk=d["trunk"], reason=d["reason"])
        return changed

    def _count_routes_on_disk(self) -> int | None:
        try:
            with open(os.path.join(self.live_dir, "vroutes"), encoding="utf-8") as f:
                return max(sum(1 for _ in f) - 1, 0)
        except FileNotFoundError:
            return None

    def once(self) -> None:
        """One pull. Errors are logged and the current tables stay; the next minute tries again."""
        try:
            cfg = self.fetch()
            if cfg is None:
                return
            self.apply(cfg)
            self.etag = getattr(self, "_next_etag", None)
        except (ConfigError, urllib.error.URLError, json.JSONDecodeError, subprocess.SubprocessError, OSError) as e:
            log("config not applied; keeping the last good tables", error=type(e).__name__, detail=str(e)[:200] if isinstance(e, ConfigError) else "")


def from_env(env: dict[str, str] | None = None) -> Agent:
    """Builds the agent from the environment; refuses to start without its secrets."""
    env = dict(os.environ if env is None else env)
    key = base64.b64decode(env.get("VOICE_CONFIG_KEY", ""))
    token = env.get("VOICE_CONFIG_TOKEN", "")
    if len(key) != 32 or len(token) < 32:
        raise SystemExit("VOICE_CONFIG_KEY (32 bytes, base64) and VOICE_CONFIG_TOKEN (32+ characters) are required")
    url = env.get("VOICE_CONFIG_URL", "")
    if not url.startswith("https://") and env.get("VOICE_ENV") != "test":
        raise SystemExit("VOICE_CONFIG_URL must be https")
    # Private trunk addresses are only for the local rig, where every fake carrier is on 127.0.0.x.
    allow_private = env.get("VOICE_ALLOW_PRIVATE_TRUNKS") == "1" and env.get("VOICE_ENV") == "test"
    internal = [x for x in env.get("VOICE_INTERNAL_CIDRS", "").split(",") if x]
    targets = [x for x in env.get("VOICE_APP_TARGETS", "").split(",") if x]
    try:
        for net in internal:
            ipaddress.ip_network(net, strict=False)
    except ValueError:
        raise SystemExit("VOICE_INTERNAL_CIDRS must be a comma-separated list of networks, such as 10.0.1.0/24")
    if not all(re.fullmatch(r"[A-Za-z0-9.\-]{1,253}:[0-9]{1,5}", t) for t in targets):
        raise SystemExit("VOICE_APP_TARGETS must be host:port, comma separated")
    try:
        edge_count = int(env.get("VOICE_EDGE_COUNT", "1"))
    except ValueError:
        raise SystemExit("VOICE_EDGE_COUNT must be a whole number")
    if not 1 <= edge_count <= 50:
        raise SystemExit("VOICE_EDGE_COUNT must be between 1 and 50")
    return Agent(
        url=url, token=token, key=key,
        live_dir=env.get("VOICE_LIVE_DIR", "/etc/kamailio/live"),
        settings=Settings(internal=internal, app_targets=targets, edge_count=edge_count),
        kamcmd=env.get("KAMCMD", "kamcmd -s unix:/run/kamailio/kamailio_ctl").split(),
        allow_private=allow_private,
        allow_shrink=env.get("VOICE_ALLOW_SHRINK") == "1",
    )


def main(argv: list[str]) -> None:
    agent = from_env()
    interval = int(os.environ.get("VOICE_CONFIG_INTERVAL", "60"))
    while True:
        agent.once()
        if "--once" in argv:
            return
        time.sleep(interval)


if __name__ == "__main__":
    main(sys.argv[1:])
