/**
 * Warning words in red under a message box (BetaSMS spec, business rule XIII: the sender is told when the message
 * contains a word networks may filter, sees it in red, and decides whether to send). Only the super admin's 'warn'
 * words reach the browser (messaging.my_warn_words); the match is the gateway's own (products/messaging/messaging/word-match.ts).
 * Nothing is blocked here: the message still goes if the person sends it, at their own risk, as the spec asks.
 */
"use client";
import { warnHits, type WarnWord } from "@/products/messaging/messaging/word-match";

/** Renders nothing when the text is clean; otherwise each matched word in red with the super admin's reason. */
export function WarnWords({ text, sender, words, country = null, id }: { text: string; sender: string; words: readonly WarnWord[]; country?: string | null; id?: string }) {
  if (!words.length || (!text.trim() && !sender)) return null;
  const hits = warnHits(text, sender, words, country);
  if (!hits.length) return null;
  return (
    <div className="notice alert small" role="status" id={id}>
      <div className="stack s4">
        <b>{hits.length === 1 ? "This word may stop your message from being delivered" : "These words may stop your message from being delivered"}</b>
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          {hits.map((h) => <li key={h.appliesTo + h.pattern}><b style={{ color: "var(--alert)" }}>{h.pattern}</b>{h.appliesTo === "sender" ? " (in the sender name)" : ""}: {h.reason}</li>)}
        </ul>
        <span>You can still send it. Changing the wording usually gets more texts delivered.</span>
      </div>
    </div>
  );
}
