/**
 * What the Send button may promise after "Check the cost". Kept apart from the screen so it can be tested: the button once
 * said "Send to 2 numbers" when neither had a price, and started a campaign that could reach nobody (finding F-036).
 */

/** How many numbers will really be sent to, whether sending may start, and the note about the ones left out. */
export type SendPlan = { going: number; canSend: boolean; note: string | null };

/**
 * Counts only numbers on networks with a price, because the rest are never sent. Someone sending from an allowance
 * (`allowanceLeft` not null) can't start until those are removed: the server refuses, as it can't check what they'd cost.
 */
export function sendPlan(lines: readonly { numbers: number; costUcr: unknown }[], allowanceLeft: number | null): SendPlan {
  const going = lines.reduce((a, l) => a + (l.costUcr === null ? 0 : l.numbers), 0);
  const left = lines.reduce((a, l) => a + (l.costUcr === null ? l.numbers : 0), 0);
  if (!left) return { going, canSend: going > 0, note: null };
  const one = left === 1;
  const who = `${left.toLocaleString("en-US")} ${one ? "number is on a network" : "numbers are on networks"} we don’t price yet.`;
  if (allowanceLeft !== null) return { going, canSend: false, note: `${who} Remove ${one ? "it" : "them"}, or ask the owner to send this.` };
  return { going, canSend: going > 0, note: `${who} ${one ? "It" : "They"} won’t be sent.` };
}

/** One line of a cost check: the people on a network and what sending to them costs. */
export type CostLine = { country: string; network: string; numbers: number; priceUcr: number | null; costUcr: number | null };

/**
 * The cost lines of several messages sent to the same people, one line per network (owner, 22 Dec 2026: "you can add
 * more messages so you can schedule it"). People are counted once, from the first message, since every message goes
 * to the same list; the cost is every message's added up. A network any message can't price stays unpriced, because
 * those numbers aren't sent. The price per text differs by message length, so none is shown.
 */
export function combineLines(perMessage: readonly (readonly CostLine[])[]): CostLine[] {
  const out = new Map<string, CostLine>();
  perMessage.forEach((lines, i) => lines.forEach((l) => {
    const key = `${l.country}:${l.network}`, had = out.get(key);
    if (!had) { out.set(key, { country: l.country, network: l.network, numbers: i === 0 ? l.numbers : 0, priceUcr: null, costUcr: l.costUcr }); return; }
    if (i === 0) had.numbers = l.numbers;
    had.costUcr = had.costUcr === null || l.costUcr === null ? null : had.costUcr + l.costUcr;
  }));
  return [...out.values()];
}

/** When a message goes: now, or at a time the person chose. */
export type When = { when: "now" | "later"; at: string };

/** Furthest ahead a message may be scheduled: the server's own limit (startCampaign, 30 days). */
const MAX_AHEAD_MS = 30 * 86_400_000;

/** Why a message's time can't be used, in plain words, or null. The server checks again when it starts. */
export function scheduleProblem(w: When, now = new Date()): string | null {
  if (w.when === "now") return null;
  const at = w.at ? new Date(w.at) : null;
  if (!at || Number.isNaN(at.getTime())) return "Choose when this message goes.";
  if (at.getTime() <= now.getTime()) return "That time has already passed. Choose a later one.";
  if (at.getTime() - now.getTime() > MAX_AHEAD_MS) return "Choose a time within the next 30 days.";
  return null;
}

/**
 * Phone numbers typed or pasted into the box, separated by commas, new lines or spaces (owner: "normal text separated
 * with comma"), each once and in order. Spaces inside a number ("0803 123 4567") are read as part of it.
 */
export function typedNumbers(text: string): string[] {
  const found = text.split(/[,;\n]+/).flatMap((part) => part.match(/\+?\d[\d ()-]{5,20}\d/g) ?? [])
    .map((x) => x.replace(/[ ()-]/g, "")).filter((x) => /^\+?\d{7,16}$/.test(x));
  return [...new Set(found)];
}

/** One line of the live estimate: a network, how many numbers are on it, and what every message to them costs, in µcr. */
export type EstimateLine = { network: string; numbers: number; costUcr: number | null };

/**
 * The count and cost per network shown while numbers are typed or chosen, before the check (owner, 22 Dec 2026: "this
 * should have a breakdown of network and cost of the SMS"). Each message's parts times the network's price, for every
 * number on it. "abroad" (numbers outside Nigeria) and any network without a price have no cost here: the check
 * prices them, and the gateway never sends to a network without one. Numbers on the DND list are skipped when sent and
 * not charged, so the real cost can be lower; the page says so.
 */
export function estimateLines(perNetwork: Readonly<Record<string, number>>, partsPerMessage: readonly number[], prices: Readonly<Record<string, number | null>>,
  order: readonly string[] = ["mtn", "airtel", "glo", "9mobile", "other", "abroad"]): { lines: EstimateLine[]; totalUcr: number } {
  const parts = partsPerMessage.reduce((a, p) => a + p, 0);
  const lines = order.filter((k) => (perNetwork[k] ?? 0) > 0).map((k) => {
    const price = k === "abroad" ? null : prices[k] ?? null;
    return { network: k, numbers: perNetwork[k], costUcr: price === null ? null : price * parts * perNetwork[k] };
  });
  return { lines, totalUcr: lines.reduce((a, l) => a + (l.costUcr ?? 0), 0) };
}
