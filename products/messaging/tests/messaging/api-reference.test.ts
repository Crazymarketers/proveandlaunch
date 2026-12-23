/*
 * The public SMS API reference (/developers/sms-api) must say exactly what the gateway does. These checks read the
 * gateway's Kotlin source and the database's error explanations directly, so a new code, status or endpoint added
 * there without a line on the page fails here (sms/guidelines/documentation.md rule 3: a new code is documented in
 * the same pull request). No database needed.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { API_CODES, API_CODE_GROUPS, API_ENDPOINTS, DELIVERY_ERRORS, MESSAGE_STATUSES, apiBaseUrl } from "@/products/messaging/messaging/api-reference";
import { pathProducts } from "@/platform/identity/entitlements";

const REPO = join(__dirname, "../../../..");
const HTTP_API = readFileSync(join(REPO, "sms/gateway/src/main/kotlin/com/proveandlaunch/smsgateway/http/HttpApi.kt"), "utf8");
const byCode = new Map(API_CODES.map((c) => [c.code, c]));

/** The newest migration that defines messaging.gw_error_meaning: the one the live database runs. */
function errorMeaningSql(): string {
  const dir = join(REPO, "shared/db/migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  let body = "";
  for (const f of files) {
    const src = readFileSync(join(dir, f), "utf8");
    const at = src.indexOf("function messaging.gw_error_meaning");
    if (at >= 0) body = src.slice(at, src.indexOf("$$;", at));
  }
  return body;
}

describe("SMS API reference matches the gateway", () => {
  it("lists every request-level error the gateway answers, with the same HTTP status", () => {
    const seen = [...HTTP_API.matchAll(/(\d{3})(?:,| to) error\("([a-z_]+)"/g)].map((m) => ({ http: Number(m[1]), code: m[2] }));
    expect(seen.length).toBeGreaterThan(10);
    for (const s of seen) {
      expect(byCode.get(s.code), `${s.code} is answered by the gateway but missing from sms/api/codes.json`).toBeDefined();
      expect(byCode.get(s.code)!.http, `${s.code} HTTP status`).toBe(s.http);
    }
  });

  it("lists every per-number refusal code, with the HTTP status a send gets when all numbers share it", () => {
    const codeOf = HTTP_API.slice(HTTP_API.indexOf("fun codeOf"), HTTP_API.indexOf("fun httpStatusOf"));
    // Words passed into a call (reason.contains("country")) are tests on the reason, not answers.
    const words = [...codeOf.matchAll(/(?<!\()"([a-z_]+)"/g)].map((m) => m[1]);
    expect(words).toContain("dnd");
    const statusOf = HTTP_API.slice(HTTP_API.indexOf("fun httpStatusOf"), HTTP_API.indexOf("fun json("));
    const mapped = new Map<string, number>();
    for (const line of statusOf.split("\n")) {
      const m = line.match(/^\s*((?:"[a-z_]+",?\s*)+)->\s*(\d{3})/);
      if (m) for (const w of m[1].matchAll(/"([a-z_]+)"/g)) mapped.set(w[1], Number(m[2]));
    }
    for (const w of words) {
      expect(byCode.get(w), `${w} is a refusal code but missing from sms/api/codes.json`).toBeDefined();
      expect(byCode.get(w)!.http, `${w} HTTP status`).toBe(mapped.get(w) ?? 400);
    }
  });

  it("numbers every code once, inside its group, and never reuses a word", () => {
    const numbers = API_CODES.map((c) => c.number);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(byCode.size).toBe(API_CODES.length);
    expect(API_CODE_GROUPS.flatMap((g) => g.codes)).toHaveLength(API_CODES.length);
    for (const c of API_CODES) {
      expect(c.meaning.length, c.code).toBeGreaterThan(10);
      expect(c.fix.length, c.code).toBeGreaterThan(10);
    }
  });

  it("explains every delivery error the database explains, in the same words", () => {
    const sql = errorMeaningSql();
    const ours = new Map(DELIVERY_ERRORS.map((d) => [d.code, d.meaning]));
    const whens = [...sql.matchAll(/when p_code (?:= '([^']+)'|in \(([^)]+)\)) then '((?:[^']|'')+)'/g)];
    expect(whens.length).toBeGreaterThan(15);
    for (const w of whens) {
      const codes = w[1] ? [w[1]] : [...w[2].matchAll(/'([^']+)'/g)].map((m) => m[1]);
      const meaning = w[3].replace(/''/g, "'");
      for (const code of codes) {
        expect(ours.has(code), `${code} is explained by gw_error_meaning but missing from DELIVERY_ERRORS`).toBe(true);
        expect(ours.get(code), code).toBe(meaning);
      }
    }
  });

  it("lists exactly the message statuses the API can filter on", () => {
    const set = HTTP_API.match(/STATUSES = setOf\(([^)]+)\)/)![1];
    const statuses = [...set.matchAll(/"([a-z]+)"/g)].map((m) => m[1]).sort();
    expect(MESSAGE_STATUSES.map((s) => s.status).sort()).toEqual(statuses);
  });

  it("documents exactly the endpoints the gateway serves", () => {
    const known = HTTP_API.match(/val known = ([^\n]+)/)![1];
    const paths = [...known.matchAll(/"(\/v1[^"]+)"/g)].map((m) => m[1]);
    const documented = API_ENDPOINTS.map((e) => e.path);
    for (const p of paths) expect(documented).toContain(p);
    expect(known).toContain("MESSAGE_PATH");
    expect(documented).toContain("/v1/messages/{id}");
  });

  it("is a public page that needs no product, and shows a placeholder until the API address is set", () => {
    expect(pathProducts("/developers/sms-api")).toBeNull();
    const before = process.env.SMS_API_PUBLIC_URL;
    try {
      delete process.env.SMS_API_PUBLIC_URL;
      expect(apiBaseUrl()).toBe("https://<your SMS API address>");
      process.env.SMS_API_PUBLIC_URL = "javascript:alert(1)";
      expect(apiBaseUrl()).toBe("https://<your SMS API address>");
      process.env.SMS_API_PUBLIC_URL = "https://sms-api.example.com/";
      expect(apiBaseUrl()).toBe("https://sms-api.example.com");
    } finally {
      if (before === undefined) delete process.env.SMS_API_PUBLIC_URL; else process.env.SMS_API_PUBLIC_URL = before;
    }
  });
});
