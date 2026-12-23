import { describe, it, expect } from "vitest";
import { checkPolicy, type PolicyRequest } from "@/products/run/agents/policy";
import { Limits, type Destination } from "@/products/run/agents/types";
import { getAction, getSkill } from "@/products/run/agents/skills";

/**
 * Policy blocks (tests first, Run Stage 2). Every tool call an agent makes is checked first: consent, quiet hours,
 * jurisdiction, data class (health and legal data only to a provider with a signed BAA or a US self-hosted model;
 * personal data to an outside model only once masked) and money limits. A block is never silent: the result says which
 * check failed and why, so the orchestrator can hand the work to a person.
 */

const sms = getAction(getSkill("recall")!, "invite")!;
const email = getAction(getSkill("inbox")!, "reply")!;
const book = getAction(getSkill("scheduling")!, "book")!;
const refund = getAction(getSkill("follow_up")!, "propose_payment_plan")!;

// Tuesday 2026-12-08 16:00 UTC = 10:00 Chicago (area code 214, Dallas). 03:00 UTC Wednesday = 21:00 Chicago.
const DAY = new Date("2026-12-08T16:00:00Z");
const NIGHT = new Date("2026-12-09T03:30:00Z");
const limits = Limits.parse({ maxMoneyCents: 20_000, maxDiscountPct: 10, channels: ["sms", "email", "calendar"] });
const internal: Destination = { kind: "internal" };
const outsideNoBaa: Destination = { kind: "model", key: "llm_a", hosting: "outside", baa: false };
const outsideBaa: Destination = { kind: "model", key: "llm_b", hosting: "outside", baa: true };
const selfHostedUs: Destination = { kind: "model", key: "local_llm", hosting: "self_hosted_us", baa: false };

const req = (over: Partial<PolicyRequest> = {}): PolicyRequest => ({
  action: sms, at: DAY, limits,
  recipient: { e164: "+12145550101", email: null, country: "US" },
  inbound: false,
  consent: { optedOut: false, express: true },
  dataClasses: ["personal"], destination: internal, masked: false,
  ...over,
});
const failed = (r: ReturnType<typeof checkPolicy>) => r.checks.filter((c) => !c.ok).map((c) => c.name);

describe("consent", () => {
  it("allows a text to someone who gave express consent, in hours", () => {
    expect(checkPolicy(req()).outcome).toBe("allow");
  });

  it("blocks anyone on the opt-out list, on every channel", () => {
    const r = checkPolicy(req({ consent: { optedOut: true, express: true } }));
    expect(r.outcome).toBe("block");
    expect(failed(r)).toContain("consent");
    expect(checkPolicy(req({ action: email, consent: { optedOut: true, express: false } })).outcome).toBe("block");
  });

  it("blocks an outbound text or call without express consent (TCPA)", () => {
    const r = checkPolicy(req({ consent: { optedOut: false, express: false } }));
    expect(r.outcome).toBe("block");
    expect(r.checks.find((c) => c.name === "consent")?.reason).toMatch(/consent/);
  });

  it("allows replying by text inside a conversation the person started", () => {
    expect(checkPolicy(req({ inbound: true, consent: { optedOut: false, express: false } })).outcome).toBe("allow");
  });

  it("allows an outbound email without express consent unless they opted out", () => {
    expect(checkPolicy(req({ action: email, recipient: { email: "pat@example.test", country: "US" }, consent: { optedOut: false, express: false } })).outcome).toBe("allow");
  });
});

describe("quiet hours", () => {
  it("defers a text outside 8am–9pm in the recipient's time zone, with the next allowed time", () => {
    const r = checkPolicy(req({ at: NIGHT }));
    expect(r.outcome).toBe("defer");
    expect(failed(r)).toEqual(["quiet_hours"]);
    expect(r.retryAt).toBeInstanceOf(Date);
    expect(r.retryAt!.getTime()).toBeGreaterThan(NIGHT.getTime());
  });

  it("doesn't apply calling hours to a calendar booking", () => {
    expect(checkPolicy(req({ action: book, at: NIGHT, recipient: null })).outcome).toBe("allow");
  });

  it("lets a block win over a deferral", () => {
    expect(checkPolicy(req({ at: NIGHT, consent: { optedOut: true, express: true } })).outcome).toBe("block");
  });
});

describe("jurisdiction", () => {
  it("blocks contacting someone in a country the business hasn't allowed", () => {
    const r = checkPolicy(req({ recipient: { e164: "+2348031234567", email: null, country: "NG" } }));
    expect(r.outcome).toBe("block");
    expect(failed(r)).toContain("jurisdiction");
  });

  it("blocks when the recipient's country is unknown", () => {
    expect(checkPolicy(req({ recipient: { e164: "+12145550101", email: null, country: null } })).outcome).toBe("block");
  });
});

describe("data class", () => {
  it("never sends health data to an outside model without a signed BAA, even masked", () => {
    const r = checkPolicy(req({ action: book, dataClasses: ["health"], destination: outsideNoBaa, masked: true, recipient: null }));
    expect(r.outcome).toBe("block");
    expect(r.checks.find((c) => c.name === "data_class")?.reason).toMatch(/BAA/);
  });

  it("never sends legal data to an outside vendor without a signed BAA", () => {
    const vendor: Destination = { kind: "vendor", key: "voice_a", hosting: "outside", baa: false };
    expect(checkPolicy(req({ dataClasses: ["legal"], destination: vendor })).outcome).toBe("block");
  });

  it("allows health data to a provider with a signed BAA, or to a US self-hosted model", () => {
    expect(checkPolicy(req({ action: book, dataClasses: ["health"], destination: outsideBaa, masked: true, recipient: null })).outcome).toBe("allow");
    expect(checkPolicy(req({ action: book, dataClasses: ["health"], destination: selfHostedUs, recipient: null })).outcome).toBe("allow");
  });

  it("blocks personal data to an outside model unless it was masked first", () => {
    expect(checkPolicy(req({ action: book, dataClasses: ["personal"], destination: outsideNoBaa, masked: false, recipient: null })).outcome).toBe("block");
    expect(checkPolicy(req({ action: book, dataClasses: ["personal"], destination: outsideNoBaa, masked: true, recipient: null })).outcome).toBe("allow");
  });

  it("keeps health data inside the platform allowed", () => {
    expect(checkPolicy(req({ action: book, dataClasses: ["health"], destination: internal, recipient: null })).outcome).toBe("allow");
  });
});

describe("money limits", () => {
  it("blocks an amount above the business's money limit", () => {
    const r = checkPolicy(req({ action: refund, amountCents: 20_001, recipient: null }));
    expect(r.outcome).toBe("block");
    expect(failed(r)).toContain("money");
  });

  it("blocks a discount above the limit", () => {
    expect(checkPolicy(req({ discountPct: 11 })).outcome).toBe("block");
  });

  it("passes amounts inside the limit (the action's autonomy cap still sends money work to a person)", () => {
    expect(checkPolicy(req({ action: refund, amountCents: 20_000, recipient: null })).checks.find((c) => c.name === "money")?.ok).toBe(true);
  });
});

it("reports every check it ran, so the evidence log shows the whole result", () => {
  const names = checkPolicy(req()).checks.map((c) => c.name).sort();
  expect(names).toEqual(["consent", "data_class", "jurisdiction", "money", "quiet_hours"]);
});
