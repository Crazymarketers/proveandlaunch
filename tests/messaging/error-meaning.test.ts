import { describe, it, expect } from "vitest";
import { Client } from "pg";

/*
 * Plain meanings for error codes (messaging.gw_error_meaning; lesson from today's platform: raw codes helped nobody).
 * The API and webhooks show the meaning next to the code. Never a partner's name; network codes from delivery reports
 * carry "dlr:" so they are never read as SMPP statuses.
 */

async function meaning(code: string | null, status: string): Promise<string | null> {
  // The gateway's own role runs it (the API's reads go through it).
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query<{ m: string | null }>("select messaging.gw_error_meaning($1, $2) m", [code, status])).rows[0].m; }
  finally { await c.end(); }
}

describe("error code meanings", () => {
  it("explains our own codes, SMPP refusals and common network codes in plain words", async () => {
    expect(await meaning("1040", "failed")).toMatch(/no route/);
    expect(await meaning("1025", "rejected")).toMatch(/Do-Not-Disturb/);
    expect(await meaning("11", "failed")).toBe("The number isn't valid.");
    expect(await meaning("88", "failed")).toMatch(/too busy/);
    expect(await meaning("held_refused", "rejected")).toMatch(/reviewed/);
    expect(await meaning("dlr:27", "failed")).toMatch(/off or out of coverage/);
    // A network code nobody named: the general meaning with its number, never read as an SMPP status.
    expect(await meaning("dlr:11", "failed")).toMatch(/can't receive texts/);
    expect(await meaning("dlr:250", "failed")).toBe("The network couldn't deliver it (network code 250).");
    expect(await meaning("4242", "failed")).toMatch(/code 4242/);
  });

  it("says something for a final status with no code, and nothing for one still on its way or delivered", async () => {
    expect(await meaning(null, "expired")).toMatch(/validity/);
    expect(await meaning(null, "unknown")).toMatch(/never confirmed/);
    expect(await meaning(null, "delivered")).toBeNull();
    expect(await meaning(null, "submitted")).toBeNull();
  });

  it("keeps a long or odd code short in the text it shows", async () => {
    const m = (await meaning("x".repeat(40), "failed"))!;
    expect(m.length).toBeLessThan(120);
  });
});
