/**
 * The public reference for the SMS HTTP API: endpoints, examples, statuses and every answer code, in one place.
 *
 * Why a module and not words typed into the page: the page `/developers/sms-api` renders this, and
 * products/messaging/tests/messaging/api-reference.test.ts checks it against the gateway's own source (every code the gateway can answer
 * and every delivery error the database explains must be listed here), so the docs can't quietly fall behind the API.
 * The numbered code list itself lives in `sms/api/codes.json`, which the gateway reads too (owner's decision,
 * 21 Dec 2026: a number beside each word code).
 *
 * Plain data only: no database, no secrets, no provider names (businesses never see who carries their texts).
 */
import codes from "@/sms/api/codes.json";

/** One answer code: a stable number, a word, the HTTP status it comes with, what it means and what to do. */
export type ApiCode = { number: number; code: string; http: number; live: boolean; meaning: string; fix: string };
/** A block of codes that share a first digit, so a developer can handle a whole range at once. */
export type ApiCodeGroup = { from: number; title: string; about: string; codes: ApiCode[] };

/** Every answer code, grouped by thousand. `live: false` codes arrive with the username and SMS password sign-in. */
export const API_CODE_GROUPS: ApiCodeGroup[] = codes.groups.map((g) => ({
  ...g,
  codes: codes.codes.filter((c) => Math.floor(c.number / 1000) * 1000 === g.from),
}));

/** All codes in one list, for lookups and tests. */
export const API_CODES: ApiCode[] = codes.codes;

/**
 * Where customers send requests. From the environment (Twelve-Factor) because the gateway's public address differs
 * between staging and production; a plain placeholder shows until it is set, never a guessed address.
 */
export function apiBaseUrl(): string {
  const v = process.env.SMS_API_PUBLIC_URL?.trim().replace(/\/+$/, "");
  return v && /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(v) ? v : "https://<your SMS API address>";
}

/** A field in a request body or query. */
export type ApiField = { name: string; type: string; required: boolean; about: string };
/** One endpoint as the page shows it, with a curl example and a sample answer. */
export type ApiEndpoint = {
  id: string; method: "GET" | "POST"; path: string; title: string; about: string;
  fields: ApiField[]; curl: (base: string) => string; answer: string; answerStatus: number;
};

const AUTH = `-u "$PL_USERNAME:$PL_SMS_PASSWORD"`;

/** The endpoints of version 1, in the order a new developer meets them. */
export const API_ENDPOINTS: ApiEndpoint[] = [
  {
    id: "send", method: "POST", path: "/v1/messages", title: "Send a message",
    about: "One text to 1 to 1,000 numbers. Each number is accepted or refused on its own, so one bad number never stops the rest. Credits are taken when a number is accepted.",
    fields: [
      { name: "from", type: "text", required: true, about: "Your approved sender name, 1 to 15 characters." },
      { name: "to", type: "text or list", required: true, about: "One number or a list of up to 1,000, in full international form (2348031234567)." },
      { name: "text", type: "text", required: true, about: "1 to 2,000 characters, at most 10 parts. One part is 160 plain characters, or 70 with emoji or non-Latin letters." },
      { name: "class", type: "text", required: false, about: "otp, transactional or marketing. Default transactional. Marketing to Do-Not-Disturb numbers is refused, and marketing outside 08:00 to 20:00 Lagos time waits until 08:00." },
      { name: "send_at", type: "date and time", required: false, about: "Send later, up to 30 days ahead, with its offset: 2026-12-20T09:00:00+01:00." },
      { name: "validity_minutes", type: "whole number", required: false, about: "1 to 4,320. If it hasn't gone out by then it expires." },
      { name: "reference", type: "text", required: false, about: "Your own id, 1 to 64 plain characters. Comes back on the message and its delivery report." },
      { name: "report_url", type: "https address", required: false, about: "Where to post this message's delivery report. Otherwise your business's default report address is used." },
    ],
    curl: (b) => `curl ${b}/v1/messages \\\n  ${AUTH} \\\n  -H "Content-Type: application/json" \\\n  -H "Idempotency-Key: order-123" \\\n  -d '{"from":"MyShop","to":["2348031234567","2348031234"],"text":"Your order has shipped.","reference":"order-123"}'`,
    answerStatus: 202,
    answer: `{
  "accepted": 1,
  "refused": 1,
  "test": false,
  "messages": [
    { "to": "2348031234567", "id": "m_01JF...", "status": "queued", "parts": 1, "price": "4.000000", "send_at": "2026-12-21T16:20:00Z" },
    { "to": "2348031234", "error": { "number": 4001, "code": "invalid_number", "message": "This isn't a phone number we can send to." } }
  ]
}`,
  },
  {
    id: "estimate", method: "POST", path: "/v1/messages/estimate", title: "Check the cost first",
    about: "The same body as a send, and the way to test: it runs every check a send does (sign-in, sender name, allowance, your owner's rules, price) and answers the parts, the numbers and cost per network, and how many numbers would be skipped. can_send says whether you could send it now (null if we couldn't check); refusal says why not, with the same code and number as a send. Nothing is sent or charged.",
    fields: [],
    curl: (b) => `curl ${b}/v1/messages/estimate \\\n  ${AUTH} \\\n  -H "Content-Type: application/json" \\\n  -d '{"from":"MyShop","to":["2348031234567","2348051234567"],"text":"Sale ends today","class":"marketing"}'`,
    answerStatus: 200,
    answer: `{
  "parts": 1,
  "can_send": false,
  "refusal": { "code": "allowance_used", "number": 1007, "message": "Your SMS allowance doesn't cover this send. Ask your owner to raise it, or wait for it to renew." },
  "networks": [
    { "country": "NG", "network": "mtn", "numbers": 1, "cost": "4.000000" },
    { "country": "NG", "network": "glo", "numbers": 1, "cost": "4.000000" }
  ],
  "total": "8.000000",
  "skipped": { "invalid_number": 0, "dnd": 0, "no_price": 0 }
}`,
  },
  {
    id: "get", method: "GET", path: "/v1/messages/{id}", title: "Look up one message",
    about: "The message's status and times. A message from another account looks the same as one that doesn't exist.",
    fields: [],
    curl: (b) => `curl ${b}/v1/messages/m_01JF... \\\n  ${AUTH}`,
    answerStatus: 200,
    answer: `{
  "id": "m_01JF...", "status": "delivered", "class": "transactional", "from": "MyShop", "to": "2348031234567",
  "parts": 1, "price": "4.000000", "error_code": null, "error_meaning": null, "reference": "order-123",
  "accepted_at": "2026-12-21T16:20:00Z", "send_at": "2026-12-21T16:20:00Z",
  "submitted_at": "2026-12-21T16:20:01Z", "done_at": "2026-12-21T16:20:07Z"
}`,
  },
  {
    id: "list", method: "GET", path: "/v1/messages", title: "List messages",
    about: "Newest first, from the last 90 days. Pass the answer's next as after to get the following page; next is null on the last page.",
    fields: [
      { name: "since", type: "date and time", required: false, about: "Only messages accepted from this time." },
      { name: "status", type: "text", required: false, about: "Only messages in this status (see Message statuses)." },
      { name: "after", type: "message id", required: false, about: "The next value from the previous page." },
      { name: "limit", type: "whole number", required: false, about: "1 to 100 a page. Default 50." },
    ],
    curl: (b) => `curl "${b}/v1/messages?status=failed&limit=100" \\\n  ${AUTH}`,
    answerStatus: 200,
    answer: `{ "messages": [ { "id": "m_01JF...", "status": "failed", "error_code": "dlr:27", "error_meaning": "The phone was off or out of coverage until the message expired (usually).", "...": "..." } ], "next": "m_01JE..." }`,
  },
  {
    id: "balance", method: "GET", path: "/v1/balance", title: "Check your balance",
    about: "The credits you can spend on SMS now.",
    fields: [],
    curl: (b) => `curl ${b}/v1/balance \\\n  ${AUTH}`,
    answerStatus: 200,
    answer: `{ "credits": "1250.000000" }`,
  },
];

/** What a message's status means. The order is the order a message moves through them; a status never goes back. */
export const MESSAGE_STATUSES: { status: string; final: boolean; meaning: string }[] = [
  { status: "held", final: false, meaning: "Waiting for our team to review its wording before it can go." },
  { status: "scheduled", final: false, meaning: "Accepted and waiting for its send_at time, or for 08:00 if it is marketing." },
  { status: "queued", final: false, meaning: "Accepted and waiting its turn to go out." },
  { status: "submitting", final: false, meaning: "Being handed to the mobile network." },
  { status: "submitted", final: false, meaning: "The network has it; waiting for its delivery report." },
  { status: "delivered", final: true, meaning: "The phone received it." },
  { status: "failed", final: true, meaning: "The network couldn't deliver it. error_code and error_meaning say why." },
  { status: "expired", final: true, meaning: "It wasn't delivered before its validity ran out." },
  { status: "rejected", final: true, meaning: "Refused before sending, for example a number that never receives texts." },
  { status: "unknown", final: true, meaning: "The network never confirmed whether it arrived. It won't be sent again." },
  { status: "cancelled", final: true, meaning: "Stopped before it was sent." },
];

/**
 * Codes that can appear in a message's error_code after it was accepted. Mirrors messaging.gw_error_meaning in the
 * database (the test checks every code there is here). `dlr:` codes come from the mobile network and vary between
 * networks, so their meanings say "usually".
 */
export const DELIVERY_ERRORS: { code: string; meaning: string }[] = [
  { code: "skipped:unreachable", meaning: "Not sent: texts to this number haven't arrived on several recent days, so it was skipped to save the cost." },
  { code: "held_refused", meaning: "Our team reviewed this held message and didn't send it." },
  { code: "country_blocked", meaning: "Not sent: we stopped sending to this country after it was accepted. Contact support about the charge." },
  { code: "text_unreadable", meaning: "It couldn't be sent because its stored text couldn't be read. Contact support." },
  { code: "restart", meaning: "Our service restarted while handing it over, so we can't tell whether it left. It won't be sent again." },
  { code: "1025", meaning: "The number is on the Do-Not-Disturb list, which blocks promotional texts." },
  { code: "1026", meaning: "The text or sender name matched a blocked word." },
  { code: "1027", meaning: "There weren't enough credits to send it." },
  { code: "1040", meaning: "There is no route to this number's country or network yet. Contact support." },
  { code: "1041", meaning: "Every route to this network was busy. Try again in a few minutes." },
  { code: "1042", meaning: "Only part of this long message went out." },
  { code: "1043", meaning: "The network refused this message. Check the number and the text, then try again." },
  { code: "1", meaning: "The message was too long for the network." },
  { code: "8", meaning: "The network had a problem taking it. Try again later." },
  { code: "69", meaning: "The network had a problem taking it. Try again later." },
  { code: "10", meaning: "The sender name was refused by the network. Check that it is registered." },
  { code: "11", meaning: "The number isn't valid." },
  { code: "73", meaning: "The number isn't valid." },
  { code: "72", meaning: "The sender name isn't in a form the network accepts." },
  { code: "20", meaning: "The network was too busy to take it. Try again in a few minutes." },
  { code: "88", meaning: "The network was too busy to take it. Try again in a few minutes." },
  { code: "98", meaning: "Its validity period was refused by the network." },
  { code: "dlr:1", meaning: "The number isn't in use (usually)." },
  { code: "dlr:9", meaning: "The number is barred from receiving texts (usually)." },
  { code: "dlr:13", meaning: "The number is barred from receiving texts (usually)." },
  { code: "dlr:11", meaning: "This number can't receive texts (usually)." },
  { code: "dlr:27", meaning: "The phone was off or out of coverage until the message expired (usually)." },
  { code: "dlr:31", meaning: "The phone was busy and couldn't take it (usually)." },
  { code: "dlr:32", meaning: "The phone couldn't take it, often because its inbox was full (usually)." },
  { code: "dlr:34", meaning: "The mobile network had a fault (usually). Try again later." },
  { code: "dlr:36", meaning: "The mobile network had a fault (usually). Try again later." },
  { code: "dlr:<n>", meaning: "Any other network code: the network couldn't deliver it." },
];

/** The answer when a request as a whole is refused: one shape for every error, so one handler covers them all. */
export const ERROR_SHAPE = `{
  "error": {
    "number": 3001,
    "code": "no_credit",
    "message": "There aren't enough credits for this message."
  }
}`;

/** A delivery report as it is posted to your report address. The message text is never included. */
export const WEBHOOK_EXAMPLE = `POST /your/report/address
PL-Signature: t=1766334007,v1=5f2b...
PL-Event-Id: ev_01JF...
Content-Type: application/json

{
  "event": "message.status", "event_id": "ev_01JF...", "id": "m_01JF...", "status": "failed",
  "error_code": "dlr:27", "error_meaning": "The phone was off or out of coverage until the message expired (usually).",
  "reference": "order-123", "to": "2348031234567", "parts": 1, "done_at": "2026-12-21T16:24:00Z"
}`;

/** How to check a report really came from us (HMAC-SHA256 over the time, a dot and the raw body). */
export const WEBHOOK_VERIFY = `import { createHmac, timingSafeEqual } from "node:crypto";

function isFromProveAndLaunch(rawBody, header, secret) {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return false; // older than 5 minutes
  const expected = createHmac("sha256", secret).update(\`\${parts.t}.\${rawBody}\`).digest("hex");
  return expected.length === parts.v1.length && timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}`;
