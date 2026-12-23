/**
 * Page `/console/voice`. Permission checked on the server: `platform.voice.manage`.
 *
 * Our own voice network (call center blueprint v2, step 1): trunks to telcos and carriers, their rate decks, how calls
 * are routed, what customers pay, the numbers we hold and each business's limits. Design: screens sa-01 to sa-07 of the
 * call center mockups. Carrier names and costs are shown here only; businesses never see them.
 */
import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { consoleView } from "@/products/voice/voice";
import { VoiceView } from "./VoiceView";

export const metadata: Metadata = { title: "Voice network" };

/** Server-renders the page; `?list=` picks which price list's prices are shown. */
export default async function Voice({ searchParams }: PageProps<"/console/voice">) {
  const actor = await requireActor("platform.voice.manage");
  const sp = await searchParams;
  const listId = typeof sp.list === "string" && /^[0-9a-f-]{36}$/.test(sp.list) ? sp.list : undefined;
  const props = await withPlatform({ userId: actor.userId }, (q) => consoleView(q, listId));
  return <VoiceView {...props} />;
}
