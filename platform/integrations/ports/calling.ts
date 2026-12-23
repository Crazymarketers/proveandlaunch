/**
 * The calling and texting contract every voice provider implements (click-to-call, texts, numbers, carrier
 * registration). Feature code never sees which provider carries a call: it calls the integrations facade, which picks
 * an adapter that implements this port. Numbers are E.164 ("+15125550142").
 */
import type { CallOpts } from "./common";

/** Calls and texts. Numbers are E.164 ("+15125550142"). */
export interface CallingProvider {
  startCall(p: { to: string; from: string; record: boolean }, o: CallOpts): Promise<{ callId: string }>;
  endCall(callId: string, o: CallOpts): Promise<void>;
  getRecording(callId: string, o: CallOpts): Promise<{ url: string; expiresAt: string } | null>;
  getTranscript(callId: string, o: CallOpts): Promise<{ text: string } | null>;
  sendText(p: { to: string; from: string; body: string }, o: CallOpts): Promise<{ messageId: string }>;
}

/**
 * The extra steps a provider that carries calls on the platform's own voice account offers (programmable call control,
 * numbers, browser phones and carrier texting registration). A business's own phone system (RingCentral) needs none of
 * these: its calls are recorded through the facade. Optional: routing treats a missing one as not supported.
 */
export type LegState = { tenant: string; call: string; leg: "agent" | "lead" };
/** A number a provider offers to buy. */
export type AvailableNumber = { e164: string; locality: string; region: string; texting: boolean; monthlyCents: number | null };
/** A business's details for US texting (10DLC) brand registration. */
export type BrandInput = {
  legalName: string; displayName: string; ein: string; entityType: "PRIVATE_PROFIT" | "PUBLIC_PROFIT" | "NON_PROFIT";
  vertical: string; website: string; email: string; phone: string; street: string; city: string; state: string; postalCode: string; country: "US";
};
/** A texting campaign registration. */
export type CampaignInput = { brandId: string; useCase: string; description: string; sampleMessages: string[]; messageFlow: string; optOutMessage: string; helpMessage: string };

/** Platform-owned calling and texting: browser calls, numbers, texts and 10DLC registration. */
export interface TelephonyProvider {
  /** Dials `to` from `from`. `link` joins the new leg to an existing one (the rep's browser leg). */
  dial(p: { to: string; from: string; state: LegState; link?: string; timeoutSecs?: number }, o: CallOpts): Promise<{ legId: string }>;
  speak(legId: string, text: string, o: CallOpts): Promise<void>;
  bridge(legId: string, otherLegId: string, o: CallOpts): Promise<void>;
  startRecording(legId: string, o: CallOpts): Promise<void>;
  hangup(legId: string, o: CallOpts): Promise<void>;
  /** Downloads a finished recording (its address came in the provider's signed event). */
  fetchRecording(url: string, o: CallOpts): Promise<{ bytes: Uint8Array; contentType: "audio/mpeg" | "audio/wav" }>;
  deleteRecording(recordingId: string, o: CallOpts): Promise<void>;
  /** A browser phone login for one rep, and a short-lived token for it. */
  createAgent(name: string, o: CallOpts): Promise<{ credentialId: string; sipUsername: string }>;
  agentToken(credentialId: string, o: CallOpts): Promise<{ token: string }>;
  deleteAgent(credentialId: string, o: CallOpts): Promise<void>;
  searchNumbers(p: { areaCode?: string; locality?: string; region?: string; limit: number }, o: CallOpts): Promise<AvailableNumber[]>;
  orderNumber(p: { e164: string; messagingProfileId: string | null }, o: CallOpts): Promise<{ orderId: string; status: "pending" | "success" | "failure" }>;
  releaseNumber(e164: string, o: CallOpts): Promise<void>;
  createMessagingProfile(name: string, o: CallOpts): Promise<{ profileId: string }>;
  registerBrand(b: BrandInput, o: CallOpts): Promise<{ brandId: string }>;
  registerCampaign(c: CampaignInput, o: CallOpts): Promise<{ campaignId: string }>;
  campaignStatus(campaignId: string, o: CallOpts): Promise<{ status: "pending" | "approved" | "rejected"; raw: string; reason: string | null }>;
  assignNumberToCampaign(e164: string, campaignId: string, o: CallOpts): Promise<void>;
  /** Sends a text from the business's own messaging profile, so the carrier's STOP blocks apply per business. */
  sendBusinessText(p: { to: string; from: string; body: string; messagingProfileId: string | null }, o: CallOpts): Promise<{ messageId: string; segments: number }>;
}

/** Calling plus any telephony features the provider offers. */
export type FullCallingProvider = CallingProvider & Partial<TelephonyProvider>;
