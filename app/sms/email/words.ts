/** Email newsletter words for the browser and the server pages (BetaSMS spec phase 5b): no server code here. */

/** A newsletter's state in plain words, and the tag it wears. */
export const NEWSLETTER_STATE: Record<"draft" | "sending" | "done" | "stopped", [string, string]> = { draft: ["Draft", ""], sending: ["Sending", "lime"], done: ["Sent", "ok"], stopped: ["Stopped", "ghost"] };
/** A From address's state, and its tag. */
export const SENDER_STATE: Record<"pending" | "approved" | "refused", [string, string]> = { pending: ["Waiting for us", "warn"], approved: ["Approved", "ok"], refused: ["Refused", "alert"] };
/** One address's state in plain words. */
export const EMAIL_WORDS: Record<string, string> = { waiting: "Waiting", sending: "Sending", sent: "Sent", failed: "Couldn’t send", opted_out: "Unsubscribed, not sent" };
/** A share as a whole percent with one decimal, or a dash. */
export const rate = (part: number, whole: number) => (whole ? `${((part / whole) * 100).toFixed(1)}%` : "—");
