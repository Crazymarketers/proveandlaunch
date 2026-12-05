# SPDX-License-Identifier: Apache-2.0
"""A locked-down reader for a business's own website, for the smart brief.

The URL is the business's text, so it is treated as hostile (server-side request forgery):
- https only, port 443, no user name or password in the URL, a host name (never an IP address);
- the name is resolved here and every address must be a public one (no private, loopback, link-local, carrier-grade
  NAT, multicast or reserved ranges), then the connection goes to that checked address, with TLS verified for the
  name, so a second DNS answer can't swap in an internal address;
- at most 3 redirects, each checked the same way; HTML or plain text only; at most 1.5 MB read; 8 s per step;
- no cookies, no JavaScript, nothing sent but a plain GET with a generic user agent.

Only visible words come back: title, description, headings and body text, capped. The page is untrusted content: the
brief prompt fences it as data.
"""
from __future__ import annotations

import http.client
import ipaddress
import socket
import ssl
from dataclasses import dataclass, field
from html.parser import HTMLParser
from typing import Callable
from urllib.parse import urljoin, urlsplit

MAX_BYTES = 1_500_000
MAX_REDIRECTS = 3
TIMEOUT = 8.0
MAX_TEXT = 6000
USER_AGENT = "Mozilla/5.0 (compatible; research-brief-reader/1.0)"


class PageRefused(Exception):
    """The URL or the page can't be read safely. The message is safe to show."""


@dataclass
class Page:
    """The words of one page."""
    url: str
    title: str = ""
    description: str = ""
    headings: list[str] = field(default_factory=list)
    text: str = ""


def check_url(url: str) -> tuple[str, str]:
    """(host, path?query) for a URL we may fetch, or PageRefused."""
    u = urlsplit(url.strip())
    if u.scheme != "https":
        raise PageRefused("Use your website's https:// address.")
    if u.username or u.password or "@" in u.netloc:
        raise PageRefused("That address can't be read.")
    if u.port not in (None, 443):
        raise PageRefused("That address can't be read.")
    host = (u.hostname or "").rstrip(".").lower()
    if not host or "." not in host or len(host) > 253:
        raise PageRefused("That address can't be read.")
    try:
        ipaddress.ip_address(host.strip("[]"))
        raise PageRefused("Use your website's name, not a numeric address.")
    except ValueError:
        pass
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal", ".lan", ".home", ".corp")):
        raise PageRefused("That address can't be read.")
    return host, (u.path or "/") + (f"?{u.query}" if u.query else "")


def public_addresses(host: str, resolve: Callable = socket.getaddrinfo) -> list[str]:
    """Every address the name resolves to, if all are public; otherwise PageRefused."""
    try:
        infos = resolve(host, 443, type=socket.SOCK_STREAM)
    except OSError:
        raise PageRefused("We couldn't find that website.") from None
    addrs = sorted({i[4][0] for i in infos})
    if not addrs:
        raise PageRefused("We couldn't find that website.")
    for a in addrs:
        ip = ipaddress.ip_address(a.split("%")[0])
        mapped = getattr(ip, "ipv4_mapped", None)
        if mapped:
            ip = mapped
        if not ip.is_global or ip.is_multicast or ip.is_reserved:
            raise PageRefused("That address can't be read.")
    return addrs


class _Pinned(http.client.HTTPSConnection):
    """HTTPS to one checked address, with TLS verified for the host name."""

    def __init__(self, host: str, ip: str):
        super().__init__(host, 443, timeout=TIMEOUT, context=ssl.create_default_context())
        self._ip = ip

    def connect(self):
        sock = socket.create_connection((self._ip, 443), timeout=TIMEOUT)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def _request(host: str, ip: str, path: str) -> tuple[int, dict[str, str], bytes]:
    c = _Pinned(host, ip)
    try:
        c.request("GET", path, headers={"Host": host, "User-Agent": USER_AGENT, "Accept": "text/html,text/plain;q=0.8", "Accept-Encoding": "identity"})
        r = c.getresponse()
        headers = {k.lower(): v for k, v in r.getheaders()}
        body = r.read(MAX_BYTES + 1) if r.status == 200 else b""
        return r.status, headers, body
    finally:
        c.close()


class _Words(HTMLParser):
    SKIP = {"script", "style", "noscript", "svg", "template", "iframe", "head"}
    BLOCK = {"p", "li", "h1", "h2", "h3", "h4", "td", "blockquote", "section", "article", "div", "br"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.skip = 0
        self.tag: list[str] = []
        self.title = ""
        self.description = ""
        self.headings: list[str] = []
        self.parts: list[str] = []
        self._in_title = False
        self._head: list[str] | None = None

    def handle_starttag(self, tag, attrs):
        a = {k.lower(): (v or "") for k, v in attrs}
        if tag == "meta" and (a.get("name", "").lower() == "description" or a.get("property", "").lower() == "og:description") and not self.description:
            self.description = " ".join(a.get("content", "").split())[:400]
        if tag == "title":
            self._in_title = True
        if tag in self.SKIP and tag != "head":
            self.skip += 1
        if tag in ("h1", "h2", "h3"):
            self._head = []
        if tag in self.BLOCK:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag == "title":
            self._in_title = False
        if tag in self.SKIP and tag != "head" and self.skip:
            self.skip -= 1
        if tag in ("h1", "h2", "h3") and self._head is not None:
            h = " ".join(" ".join(self._head).split())
            if h and len(self.headings) < 20:
                self.headings.append(h[:200])
            self._head = None

    def handle_data(self, data):
        if self._in_title:
            self.title = (self.title + " " + data).strip()[:200]
            return
        if self.skip:
            return
        if self._head is not None:
            self._head.append(data)
        self.parts.append(data)


def words(html: str) -> tuple[str, str, list[str], str]:
    """(title, description, headings, text) of an HTML page: visible words only, capped."""
    p = _Words()
    p.feed(html)
    p.close()
    lines = [" ".join(x.split()) for x in "".join(p.parts).split("\n")]
    text = "\n".join(x for x in lines if len(x) > 1)
    return " ".join(p.title.split()), p.description, p.headings, text[:MAX_TEXT]


def fetch_page(url: str, resolve: Callable = socket.getaddrinfo, request: Callable = _request) -> Page:
    """Reads one page safely (see the module notes). PageRefused when it can't."""
    current = url
    for _ in range(MAX_REDIRECTS + 1):
        host, path = check_url(current)
        ip = public_addresses(host, resolve)[0]
        try:
            status, headers, body = request(host, ip, path)
        except (OSError, ssl.SSLError, http.client.HTTPException):
            raise PageRefused("We couldn't reach that website.") from None
        if status in (301, 302, 303, 307, 308):
            loc = headers.get("location", "")
            if not loc:
                raise PageRefused("That website sent us nowhere.")
            current = urljoin(current, loc)
            continue
        if status != 200:
            raise PageRefused("That website didn't return a page.")
        ctype = headers.get("content-type", "").split(";")[0].strip().lower()
        if ctype not in ("text/html", "application/xhtml+xml", "text/plain"):
            raise PageRefused("That address isn't a web page.")
        if len(body) > MAX_BYTES:
            body = body[:MAX_BYTES]
        charset = "utf-8"
        for part in headers.get("content-type", "").split(";")[1:]:
            k, _, v = part.strip().partition("=")
            if k.lower() == "charset" and v:
                charset = v.strip('"').lower()
        try:
            html = body.decode(charset, errors="replace")
        except LookupError:
            html = body.decode("utf-8", errors="replace")
        if ctype == "text/plain":
            return Page(url=current, text=" ".join(html.split())[:MAX_TEXT])
        title, description, headings, text = words(html)
        return Page(url=current, title=title, description=description, headings=headings, text=text)
    raise PageRefused("That website redirected too many times.")
