/**
 * Page `/unsubscribe/[t]`. Public: the reader of a newsletter isn't signed in. Permission checked on the server:
 * none; the per-recipient token in the address is the only key (BetaSMS spec phase 5b). One button, so a link checker
 * that opens the page unsubscribes nobody.
 */
import type { Metadata } from "next";
import { Unsubscribe } from "./Unsubscribe";

export const metadata: Metadata = { title: "Unsubscribe", robots: { index: false } };

export default async function Page({ params }: { params: Promise<{ t: string }> }) {
  return <Unsubscribe token={(await params).t} />;
}
