/**
 * Voice SMS words for the browser (BetaSMS spec phase 5a). A copy of VOICE_LANGUAGES from products/messaging/messaging/voice.ts,
 * because a client component can't import the messaging module (it is server-only); products/messaging/tests/messaging/voice.test.ts
 * checks the two stay the same.
 */

/** The languages a read-out message can use, as people know them. */
export const VOICE_LANGUAGE_WORDS: Record<string, string> = { en: "English", pcm: "Pidgin", yo: "Yoruba", ha: "Hausa", ig: "Igbo", fr: "French" };

/** A send's state in plain words, and the tag it wears. */
export const VOICE_STATE: Record<"draft" | "running" | "done" | "stopped", [string, string]> = { draft: ["Draft", ""], running: ["Calling", "lime"], done: ["Done", "ok"], stopped: ["Stopped", "ghost"] };
/** How a call went, in plain words. */
export const CALL_WORDS: Record<string, string> = { waiting: "Waiting", calling: "Ringing", answered: "Answered", no_answer: "No answer", busy: "Busy", failed: "Couldn’t connect", opted_out: "Opted out, not called" };

/**
 * Words as a voice would say them, for the length shown while typing. The same rule as spokenWords in
 * products/messaging/messaging/voice.ts, which prices the message (each digit is a word, and every 8 letters of a long word);
 * products/messaging/tests/messaging/voice.test.ts checks they agree.
 */
export const spokenWordsEstimate = (text: string) => text.trim().split(/\s+/).filter(Boolean)
  .reduce((n, w) => n + Math.max(1, (w.match(/[0-9]/g)?.length ?? 0) + Math.ceil(w.replace(/[0-9]/g, "").length / 8)), 0);
