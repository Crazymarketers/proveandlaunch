import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { captureException, parseDsn, scrubPath, scrubText, setSentryHttp, resetSentryLimiter, sentryConfigured } from "@/shared/observability/sentry";
import { onRequestError } from "@/instrumentation";

const DSN = "https://abc123publickey@o4500000.ingest.us.sentry.io/4500001";
type Call = { url: string; headers: Record<string, string>; lines: unknown[] };
let calls: Call[];
let status = 200;

beforeEach(() => {
  calls = []; status = 200; resetSentryLimiter();
  setSentryHttp(async (url, init) => {
    calls.push({ url, headers: init.headers as Record<string, string>, lines: String(init.body).trim().split("\n").map((l) => JSON.parse(l)) });
    return new Response("{}", { status });
  });
  process.env.SENTRY_DSN = DSN;
  process.env.APP_ENV = "production";
});
afterEach(() => { setSentryHttp(null); delete process.env.SENTRY_DSN; process.env.APP_ENV = "development"; });

const event = (c: Call) => c.lines[2] as {
  environment: string; tags: Record<string, string>; request?: { method?: string; url: string }; transaction?: string;
  exception: { values: { type: string; value: string; stacktrace: { frames: { filename?: string }[] } }[] };
};

describe("Sentry error reporting", () => {
  it("is off without a DSN, and only accepts Sentry's own https hosts", async () => {
    delete process.env.SENTRY_DSN;
    expect(sentryConfigured()).toBe(false);
    expect(await captureException(new Error("x"), { kind: "request" })).toBe(false);
    expect(calls).toHaveLength(0);
    expect(parseDsn("http://k@o1.ingest.sentry.io/1")).toBeNull();
    expect(parseDsn("https://k@evil.example/1")).toBeNull();
    expect(parseDsn("https://k@o1.ingest.sentry.io.evil.example/1")).toBeNull();
    expect(parseDsn("not a url")).toBeNull();
    expect(parseDsn(DSN)?.endpoint).toBe("https://o4500000.ingest.us.sentry.io/api/4500001/envelope/");
  });

  it("sends an envelope with the error, the route and the reference the user sees", async () => {
    const err = Object.assign(new Error("Cannot read properties of undefined (reading 'name')"), { digest: "2817364" });
    expect(await captureException(err, { kind: "request", method: "GET", path: "/app/team/0b0e6c1e-1c2b-4c6a-9b1a-6f1c5d2e9a10?tab=roles", routePath: "/app/team/[id]", routeType: "render" })).toBe(true);
    expect(calls).toHaveLength(1);
    const c = calls[0];
    expect(c.url).toBe("https://o4500000.ingest.us.sentry.io/api/4500001/envelope/");
    expect(c.headers["x-sentry-auth"]).toContain("sentry_key=abc123publickey");
    expect((c.lines[1] as { type: string }).type).toBe("event");
    const e = event(c);
    expect(e.environment).toBe("production");
    expect(e.tags).toMatchObject({ kind: "request", digest: "2817364", route_type: "render" });
    expect(e.transaction).toBe("/app/team/[id]");
    expect(e.request).toEqual({ method: "GET", url: "/app/team/[id]" });
    expect(e.exception.values[0]).toMatchObject({ type: "Error", value: "Cannot read properties of undefined (reading 'name')" });
    expect(e.exception.values[0].stacktrace.frames.length).toBeGreaterThan(0);
  });

  it("never sends personal data, tokens or keys", async () => {
    const err = new Error("Duplicate maria.lopez@brightsmile.example from 203.0.113.9 with key sk_test_51AbCdEfGhIjKlMn and token=abcdef123456");
    await captureException(err, { kind: "request", method: "POST", path: "/invite/Zm9vYmFyYmF6cXV4cXV1eGZvb2JhcmJhenF1eA?email=maria@x.example" });
    const text = JSON.stringify(calls[0].lines);
    for (const bad of ["maria.lopez@", "maria@x.example", "203.0.113.9", "sk_test_51AbCdEfGhIjKlMn", "abcdef123456", "Zm9vYmFyYmF6cXV4cXV1eGZvb2JhcmJhenF1eA"]) expect(text).not.toContain(bad);
    expect(event(calls[0]).request?.url).toBe("/invite/[token]");
  });

  it("blanks tokens in reset links and long ids in paths", () => {
    expect(scrubPath("/reset/abc.def?x=1")).toBe("/reset/[token]");
    expect(scrubPath("/sales/leads/1234567")).toBe("/sales/leads/[value]");
    expect(scrubText("Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlc2lnbmF0dXJl")).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  });

  it("never throws when Sentry is down, slow or refuses", async () => {
    status = 429;
    expect(await captureException(new Error("a"), { kind: "worker" })).toBe(false);
    setSentryHttp(async () => { throw new Error("network down"); });
    expect(await captureException(new Error("b"), { kind: "worker" })).toBe(false);
  });

  it("caps events per minute so an error loop can't use up the monthly quota", async () => {
    for (let i = 0; i < 50; i++) await captureException(new Error(`loop ${i}`), { kind: "request" });
    expect(calls).toHaveLength(20);
  });

  it("is wired to Next.js through instrumentation.onRequestError", async () => {
    await onRequestError(Object.assign(new Error("boom"), { digest: "99" }),
      { path: "/console/businesses?q=acme", method: "GET", headers: { cookie: "__Host-mf_session=secret-session" } },
      { routerKind: "App Router", routePath: "/console/businesses", routeType: "render", renderSource: "react-server-components" });
    expect(calls).toHaveLength(1);
    const e = event(calls[0]);
    expect(e.tags.digest).toBe("99");
    expect(e.request?.url).toBe("/console/businesses");
    expect(JSON.stringify(calls[0].lines)).not.toContain("secret-session");
  });
});
