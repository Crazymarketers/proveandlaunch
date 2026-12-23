/**
 * Page `/sms/voice`. Permission checked on the server: `sms.send` (via smsPage). Which sends a person sees is row-level
 * security on messaging.voice_campaigns: their own, and every one for the owner and marketing lead.
 *
 * Voice SMS (BetaSMS spec phase 5a, migration 0101): a recorded or read-out message phoned to a list of numbers. Saved
 * voice messages, the sends with how many answered, and one primary action: make a voice send. Loading and error
 * states come from the SMS layout.
 */

import type { Metadata } from "next";
import { myVoiceClips, myVoicePrices, myVoiceSends } from "@/products/messaging/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { VoiceView } from "./VoiceView";

export const metadata: Metadata = { title: "Voice SMS" };

export default async function SmsVoice() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const [clips, sends, prices] = [await myVoiceClips(g.actor), await myVoiceSends(g.actor), await myVoicePrices(g.actor)];
  return <VoiceView clips={clips} sends={sends} prices={prices} />;
}
