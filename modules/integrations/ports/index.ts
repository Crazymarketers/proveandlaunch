/**
 * All integration contracts in one place, plus helpers that tie a port to its operations for typed routing.
 */

import type { DataProvider } from "./data";
import type { OutreachProvider } from "./outreach";
import type { FullCallingProvider } from "./calling";
import type { CalendarProvider } from "./calendar";
import type { MailboxProvider } from "./mailbox";
import type { CredentialsProvider } from "./credentials";
import type { DiscussionProvider } from "./discussions";
import type { VoiceBroadcastProvider } from "./voice-broadcast";
import type { BulkEmailProvider } from "./bulk-email";
import type { BillsProvider } from "./bills";
import type { UssdProvider } from "./ussd";
import type { NumberLookupProvider } from "./number-lookup";
import type { Port } from "./common";

export * from "./common";
export * from "./data";
export * from "./outreach";
export * from "./calling";
export * from "./calendar";
export * from "./mailbox";
export * from "./credentials";
export * from "./discussions";
export * from "./voice-broadcast";
export * from "./bulk-email";
export * from "./bills";
export * from "./ussd";
export * from "./number-lookup";

/** The contract type for a port. */
export type PortImpl<P extends Port> = { data: DataProvider; outreach: OutreachProvider; calling: FullCallingProvider; calendar: CalendarProvider; mailbox: MailboxProvider; credentials: CredentialsProvider; discussions: DiscussionProvider; voice_broadcast: VoiceBroadcastProvider; bulk_email: BulkEmailProvider; bills: BillsProvider; ussd: UssdProvider; number_lookup: NumberLookupProvider }[P];
/** The operations a port offers. */
export type OpsOf<P extends Port> = Exclude<keyof PortImpl<P>, "sync"> & string;

/** Every required operation of each contract, for runtime checks (an adapter must implement all of a port it declares). */
export const OPERATIONS: { [P in Port]: OpsOf<P>[] } = {
  data: ["findCompanies", "findContacts", "enrichContact", "enrichCompany", "getSignals"],
  outreach: ["listSequences", "sequenceReadiness", "upsertProspect", "addToSequence", "pauseProspect", "resumeProspect", "removeProspect", "getActivity", "blockAddress", "registerWebhook", "webhookHealthy"],
  calling: ["startCall", "endCall", "getRecording", "getTranscript", "sendText"],
  calendar: ["listAvailability", "createEvent", "updateEvent", "listBusy", "cancelEvent", "getEvent", "watch", "stopWatch"],
  mailbox: ["send", "listReplies", "verify"],
  credentials: ["lookupProvider", "checkExclusion"],
  discussions: ["searchPosts"],
  voice_broadcast: ["placeCall", "callStatus"],
  bulk_email: ["sendEmail"],
  bills: ["verifyAccount", "buy", "checkOrder"],
  // The partner calls us, so these are reading its request and writing our answer, not calls out.
  ussd: ["parseRequest", "formatReply"],
  number_lookup: ["lookup"],
};
