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
