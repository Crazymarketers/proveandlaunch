import { describe, it, expect } from "vitest";
import { generateKeyPairSync, sign } from "node:crypto";
import { TELNYX_BASE, decodeState, encodeState, parseTelnyx, recordingHostAllowed, RecipientBlocked, sipUri, telnyxAdapter, verifyTelnyx } from "@/platform/integrations/adapters/telnyx";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { ProviderError } from "@/platform/integrations/errors";

/**
 * The Telnyx adapter against answers shaped like its API reference (developers.telnyx.com, read 2026-12-04).
 * No network: a fake transport answers by method and path and records every request.
 */
type Call = { method: string; url: string; path: string; headers: Record<string, string>; body: unknown };
function fake(routes: Record<string, (c: Call) => { status?: number; body?: unknown; text?: string; headers?: Record<string, string>; bytes?: Uint8Array }>) {
  const calls: Call[] = [];
  const http: Http = async (url, init) => {
    const u = new URL(url);
    const c: Call = { method: init.method, url, path: u.pathname + u.search, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(c);
    const r = routes[`${init.method} ${u.pathname}`]?.(c) ?? { status: 404, body: { errors: [{ code: "10005", title: "Resource not found" }] } };
    const text = r.text ?? JSON.stringify(r.body ?? {});
    return { status: r.status ?? 200, headers: { get: (h: string) => r.headers?.[h.toLowerCase()] ?? null }, text: async () => text,
      arrayBuffer: async () => (r.bytes ?? new Uint8Array(Buffer.from(text))).buffer as ArrayBuffer };
  };
  return { http, calls };
}
const KEY = "KEY0123456789ABCDEF_telnyx_test";
const env = { TELNYX_CALL_CONTROL_APP_ID: "cc-app-1", TELNYX_CREDENTIAL_CONNECTION_ID: "cred-conn-1", APP_URL: "https://app.example" };
const o = { signal: new AbortController().signal };
const adapter = (routes: Parameters<typeof fake>[0]) => { const f = fake(routes); return { a: telnyxAdapter({ apiKey: async () => KEY, http: f.http, env }), calls: f.calls }; };
const T = "11111111-1111-4111-8111-111111111111", CALL = "22222222-2222-4222-8222-222222222222";

describe("Telnyx adapter: call control", () => {
  it("dials with the call control app, our leg state and an idempotent command id, using the vault key", async () => {
    const { a, calls } = adapter({ "POST /v2/calls": () => ({ body: { data: { call_control_id: "v3:agent-leg", call_leg_id: "l1", call_session_id: "s1" } } }) });
    const r = await a.dial!({ to: sipUri("gencredabc"), from: "+15125550140", state: { tenant: T, call: CALL, leg: "agent" }, timeoutSecs: 30 }, o);
    expect(r).toEqual({ legId: "v3:agent-leg" });
    expect(TELNYX_BASE).toBe("https://api.telnyx.com/v2");
    expect(calls[0].headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0].body).toMatchObject({ connection_id: "cc-app-1", to: "sip:gencredabc@sip.telnyx.com", from: "+15125550140", timeout_secs: 30, command_id: `${CALL}:agent:dial` });
    expect(decodeState((calls[0].body as { client_state: string }).client_state)).toEqual({ tenant: T, call: CALL, leg: "agent" });
  });

  it("links the lead's leg to the rep's and refuses a number that isn't E.164", async () => {
    const { a, calls } = adapter({ "POST /v2/calls": () => ({ body: { data: { call_control_id: "v3:lead-leg" } } }) });
    await a.dial!({ to: "+15125550199", from: "+15125550140", state: { tenant: T, call: CALL, leg: "lead" }, link: "v3:agent-leg" }, o);
    expect(calls[0].body).toMatchObject({ link_to: "v3:agent-leg", command_id: `${CALL}:lead:dial` });
    await expect(a.dial!({ to: "512-555-0199", from: "+15125550140", state: { tenant: T, call: CALL, leg: "lead" } }, o)).rejects.toMatchObject({ kind: "bad_request" });
  });

  it("speaks the consent message, bridges, records with transcription, and treats hanging up an ended leg as done", async () => {
    const { a, calls } = adapter({
      "POST /v2/calls/v3%3Alead/actions/speak": () => ({ body: { data: { result: "ok" } } }),
      "POST /v2/calls/v3%3Alead/actions/bridge": () => ({ body: { data: { result: "ok" } } }),
      "POST /v2/calls/v3%3Alead/actions/record_start": () => ({ body: { data: { result: "ok" } } }),
      "POST /v2/calls/v3%3Alead/actions/hangup": () => ({ status: 422, body: { errors: [{ code: "90018", title: "Call has already ended" }] } }),
    });
    await a.speak!("v3:lead", "This call may be recorded.", o);
    await a.bridge!("v3:lead", "v3:agent", o);
    await a.startRecording!("v3:lead", o);
    await a.hangup!("v3:lead", o);
    expect(calls.map((c) => c.path.split("/").pop())).toEqual(["speak", "bridge", "record_start", "hangup"]);
    expect(calls[0].body).toMatchObject({ payload: "This call may be recorded.", voice: "female", language: "en-US" });
    expect(calls[1].body).toMatchObject({ call_control_id: "v3:agent" });
    expect(calls[2].body).toMatchObject({ format: "mp3", channels: "dual", transcription: true });
  });

  it("maps errors: auth, rate limit with retry-after, server, and never echoes the key or a number", async () => {
    const mk = (status: number, headers?: Record<string, string>) => adapter({ "POST /v2/calls/x/actions/bridge": () => ({ status, headers, body: { errors: [{ code: "1", title: `bad ${KEY} +15125550199` }] } }) }).a;
    await expect(mk(401).bridge!("x", "y", o)).rejects.toMatchObject({ kind: "auth" });
    await expect(mk(429, { "retry-after": "3" }).bridge!("x", "y", o)).rejects.toMatchObject({ kind: "rate_limited", retryAfterMs: 3000 });
    const e = (await mk(500).bridge!("x", "y", o).catch((x: ProviderError) => x)) as ProviderError;
    expect(e).toMatchObject({ kind: "server" });
    expect(e.message).not.toContain(KEY);
    expect(e.message).not.toContain("5550199");
  });

  it("the generic placed-call operations aren't offered (routing skips them)", async () => {
    const { a } = adapter({});
    await expect(a.startCall({ to: "+15125550199", from: "+15125550140", record: true }, o)).rejects.toMatchObject({ kind: "unsupported" });
  });
});

describe("Telnyx adapter: recordings, browser phones, numbers, texts and 10DLC", () => {
  it("downloads a recording only from Telnyx or its S3 bucket, without sending the key", async () => {
    const audio = new Uint8Array([0xff, 0xfb, 1, 2, 3]);
    const { a, calls } = adapter({ "GET /telephony-recorder-prod/rec.mp3": () => ({ bytes: audio, headers: { "content-type": "audio/mpeg", "content-length": "5" } }) });
    const r = await a.fetchRecording!("https://s3.amazonaws.com/telephony-recorder-prod/rec.mp3?X-Amz-Signature=abc", o);
    expect([...r.bytes]).toEqual([...audio]);
    expect(r.contentType).toBe("audio/mpeg");
    expect(calls[0].headers.Authorization).toBeUndefined();
    await expect(a.fetchRecording!("https://evil.example/rec.mp3", o)).rejects.toMatchObject({ kind: "bad_request" });
    expect(recordingHostAllowed("http://s3.amazonaws.com/x")).toBe(false);
    expect(recordingHostAllowed("https://telephony-recorder-prod.s3.us-east-1.amazonaws.com/x.mp3")).toBe(true);
    expect(recordingHostAllowed("https://s3.amazonaws.com.evil.example/x")).toBe(false);
  });

  it("creates a browser phone login and reads its token (plain text)", async () => {
    const { a, calls } = adapter({
      "POST /v2/telephony_credentials": () => ({ body: { data: { id: "cred-1", sip_username: "gencred123", name: "pl" } } }),
      "POST /v2/telephony_credentials/cred-1/token": () => ({ text: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sig_abc" }),
    });
    expect(await a.createAgent!("pl-11111111-22222222", o)).toEqual({ credentialId: "cred-1", sipUsername: "gencred123" });
    expect(calls[0].body).toMatchObject({ connection_id: "cred-conn-1" });
    expect(await a.agentToken!("cred-1", o)).toEqual({ token: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sig_abc" });
  });

  it("searches US numbers with voice and texting, and orders without buying twice on a retry", async () => {
    let held = false;
    const { a, calls } = adapter({
      "GET /v2/available_phone_numbers": () => ({ body: { data: [{ phone_number: "+15125550140", region_information: [{ region_type: "rate_center", region_name: "AUSTIN" }, { region_type: "state", region_name: "TX" }],
        features: [{ name: "voice" }, { name: "sms" }], cost_information: { monthly_cost: "1.00", currency: "USD" } }, { phone_number: "not-a-number" }] } }),
      "GET /v2/phone_numbers": () => ({ body: { data: held ? [{ id: "pn-1", phone_number: "+15125550140" }] : [] } }),
      "POST /v2/number_orders": () => { held = true; return { body: { data: { id: "ord-1", status: "pending" } } }; },
    });
    const found = await a.searchNumbers!({ areaCode: "512", limit: 5 }, o);
    expect(found).toEqual([{ e164: "+15125550140", locality: "AUSTIN", region: "TX", texting: true, monthlyCents: 100 }]);
    expect(decodeURIComponent(calls[0].path)).toContain("filter[national_destination_code]=512");
    expect(await a.orderNumber!({ e164: "+15125550140", messagingProfileId: "mp-1" }, o)).toEqual({ orderId: "ord-1", status: "pending" });
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ phone_numbers: [{ phone_number: "+15125550140" }], connection_id: "cc-app-1", messaging_profile_id: "mp-1" });
    // The same order again: the number is already on the account, so nothing is bought.
    expect(await a.orderNumber!({ e164: "+15125550140", messagingProfileId: "mp-1" }, o)).toMatchObject({ status: "success" });
    expect(calls.filter((c) => c.method === "POST").length).toBe(1);
  });

  it("sends a text from the business's messaging profile, and flags a carrier STOP block (40300)", async () => {
    const ok = adapter({ "POST /v2/messages": () => ({ body: { data: { id: "msg-1", parts: 2 } } }) });
    expect(await ok.a.sendBusinessText!({ to: "+15125550199", from: "+15125550140", body: "Hi", messagingProfileId: "mp-1" }, o)).toEqual({ messageId: "msg-1", segments: 2 });
    expect(ok.calls[0].body).toEqual({ from: "+15125550140", to: "+15125550199", text: "Hi", messaging_profile_id: "mp-1" });
    const blocked = adapter({ "POST /v2/messages": () => ({ status: 400, body: { errors: [{ code: "40300", title: "Blocked due to STOP message" }] } }) });
    await expect(blocked.a.sendBusinessText!({ to: "+15125550199", from: "+15125550140", body: "Hi", messagingProfileId: "mp-1" }, o)).rejects.toBeInstanceOf(RecipientBlocked);
  });

  it("registers a brand and campaign, reads the campaign status and assigns a number", async () => {
    let status = "TCR_ACCEPTED";
    const { a, calls } = adapter({
      "POST /v2/10dlc/brand": () => ({ body: { brandId: "B123ABC" } }),
      "POST /v2/10dlc/campaignBuilder": () => ({ body: { campaignId: "C456DEF" } }),
      "GET /v2/10dlc/campaignBuilder/C456DEF": () => ({ body: { campaignStatus: status, failureReasons: [{ description: "Sample message missing opt-out" }] } }),
      "POST /v2/10dlc/phoneNumberCampaign": () => ({ body: { phoneNumber: "+15125550140", campaignId: "C456DEF" } }),
    });
    expect(await a.registerBrand!({ legalName: "Acme LLC", displayName: "Acme", ein: "123456789", entityType: "PRIVATE_PROFIT", vertical: "PROFESSIONAL", website: "https://acme.example",
      email: "ops@acme.example", phone: "+15125550100", street: "1 Main St", city: "Austin", state: "TX", postalCode: "78701", country: "US" }, o)).toEqual({ brandId: "B123ABC" });
    expect(await a.registerCampaign!({ brandId: "B123ABC", useCase: "LOW_VOLUME", description: "d", messageFlow: "m", sampleMessages: ["s1 Reply STOP to opt out.", "s2"], optOutMessage: "bye", helpMessage: "help" }, o))
      .toEqual({ campaignId: "C456DEF" });
    expect(calls[1].body).toMatchObject({ brandId: "B123ABC", usecase: "LOW_VOLUME", sample1: "s1 Reply STOP to opt out.", optoutKeywords: "STOP", subscriberOptout: true });
    expect(await a.campaignStatus!("C456DEF", o)).toMatchObject({ status: "pending" });
    status = "MNO_PROVISIONED";
    expect(await a.campaignStatus!("C456DEF", o)).toMatchObject({ status: "approved", raw: "MNO_PROVISIONED" });
    status = "MNO_REJECTED";
    expect(await a.campaignStatus!("C456DEF", o)).toEqual({ status: "rejected", raw: "MNO_REJECTED", reason: "Sample message missing opt-out" });
    await a.assignNumberToCampaign!("+15125550140", "C456DEF", o);
    expect(calls.at(-1)!.body).toEqual({ phoneNumber: "+15125550140", campaignId: "C456DEF" });
  });
});

describe("Telnyx webhooks", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const PUB = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(12).toString("base64");
  const signedReq = (raw: string, at = Math.floor(Date.now() / 1000)) =>
    new Headers({ "telnyx-timestamp": String(at), "telnyx-signature-ed25519": sign(null, Buffer.from(`${at}|${raw}`), privateKey).toString("base64") });

  it("accepts Ed25519 signatures over timestamp|body and refuses tampering, other keys and old timestamps", () => {
    const raw = JSON.stringify({ data: { event_type: "call.answered", id: "e1", payload: {} } });
    expect(verifyTelnyx(raw, signedReq(raw), PUB)).toBe(true);
    expect(verifyTelnyx(raw + " ", signedReq(raw), PUB)).toBe(false);
    const other = (generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(12).toString("base64");
    expect(verifyTelnyx(raw, signedReq(raw), other)).toBe(false);
    expect(verifyTelnyx(raw, signedReq(raw, Math.floor(Date.now() / 1000) - 301), PUB)).toBe(false);
    expect(verifyTelnyx(raw, new Headers(), PUB)).toBe(false);
  });

  it("parses call events with our leg state, and drops a forged or malformed state", () => {
    const state = encodeState({ tenant: T, call: CALL, leg: "lead" });
    const [e] = parseTelnyx(JSON.stringify({ data: { event_type: "call.hangup", id: "ev-1", occurred_at: "2026-12-04T15:00:00Z",
      payload: { call_control_id: "v3:lead", client_state: state, hangup_cause: "normal_clearing", start_time: "2026-12-04T14:58:00Z", to: "+15125550199", from: "+15125550140" } } }));
    expect(e).toMatchObject({ eventId: "ev-1", kind: "call.hangup", externalId: "v3:lead", at: "2026-12-04T15:00:00.000Z",
      detail: { legId: "v3:lead", state: { tenant: T, call: CALL, leg: "lead" }, hangupCause: "normal_clearing" } });
    expect(decodeState(Buffer.from(JSON.stringify({ t: "x", c: CALL, l: "lead" })).toString("base64"))).toBeNull();
    expect(decodeState("not base64 json")).toBeNull();
  });

  it("parses recordings, transcripts and incoming texts", () => {
    const state = encodeState({ tenant: T, call: CALL, leg: "lead" });
    const [rec] = parseTelnyx(JSON.stringify({ data: { event_type: "call.recording.saved", id: "ev-2", payload: { call_leg_id: "leg-x", client_state: state, recording_id: "rec-1",
      recording_urls: { mp3: "https://s3.amazonaws.com/telephony-recorder-prod/r.mp3" } } } }));
    expect(rec).toMatchObject({ kind: "call.recording_saved", detail: { recordingId: "rec-1", recordingUrl: "https://s3.amazonaws.com/telephony-recorder-prod/r.mp3" } });
    const [tx] = parseTelnyx(JSON.stringify({ data: { event_type: "call.recording.transcription.saved", id: "ev-3", payload: { call_control_id: "v3:lead", client_state: state,
      recording_id: "rec-1", transcription_text: "This call may be recorded. Hello.", status: "completed" } } }));
    expect(tx).toMatchObject({ kind: "call.transcribed", detail: { transcript: "This call may be recorded. Hello." } });
    const [sms] = parseTelnyx(JSON.stringify({ data: { event_type: "message.received", id: "ev-4", payload: { id: "msg-in-1", direction: "inbound", text: "STOP",
      from: { phone_number: "+15125550199", carrier: "T-Mobile" }, to: [{ phone_number: "+15125550140", status: "webhook_delivered" }] } } }));
    expect(sms).toMatchObject({ kind: "text.received", externalId: "msg-in-1", detail: { from: "+15125550199", to: "+15125550140", text: "STOP", channel: "sms" } });
    expect(parseTelnyx(JSON.stringify({ data: { event_type: "number_order.complete", id: "ev-5", payload: {} } }))[0].kind).toBe("other");
  });
});
