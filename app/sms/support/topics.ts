/**
 * The support topics in words, safe for the browser (the module's TOPIC_WORDS lives behind server-only). Kept equal
 * to products/messaging/messaging/support.ts TOPIC_WORDS by products/messaging/tests/messaging/support.test.ts.
 */
export const SUPPORT_TOPIC_WORDS = {
  delivery: "Texts not delivered", billing: "Credits and payments", sender_id: "Sender names", account: "My account", complaint: "A complaint", other: "Something else",
} as const;
