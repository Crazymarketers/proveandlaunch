/**
 * The outreach contract: the business's own email sequencer (list sequences, enrol, pause, resume, remove, and
 * activity). The platform never sends sales email itself.
 */

import type { CallOpts } from "./common";

/** A prospect to enrol. */
export type ProspectInput = { email: string; firstName: string; lastName: string; company: string; title?: string };
/** What can happen to a prospect in a sequence. */
export type OutreachActivityKind = "sent" | "opened" | "clicked" | "replied" | "bounced" | "unsubscribed" | "finished" | "paused";
/** One sequence event. */
export type OutreachActivity = { at: string; kind: OutreachActivityKind; threadId?: string; sequenceId?: string };
/** A sequence the business built in its sequencer. `firstStepId` is where new prospects start. */
export type Sequence = { id: string; name: string; active: boolean; firstStepId: string | null };
/**
 * What a rep must know before a sequence starts (Rulebook 3, email): how many mailboxes send it, their daily sending
 * limit and what's left today (null = the provider didn't say), and whether every email carries an unsubscribe link.
 */
export type SequenceReadiness = { mailboxes: number; dailyLimit: number | null; remainingToday: number | null; unsubscribeLink: boolean };

/** How a sequence step reaches the person. Call and text steps become tasks for the rep; only email sends itself. */
export type SequenceStepChannel = "email" | "call" | "text";
/** One step of a sequence: on which day after enrolment (day 0 = the day they're added), how, and what it says. */
export type SequenceStep = { day: number; channel: SequenceStepChannel; message: string };

/** Email sequences: push a prospect, enrol, pause, resume or remove them, read what happened, block an address. */
export interface OutreachProvider {
  listSequences(o: CallOpts): Promise<Sequence[]>;
  sequenceReadiness(sequenceId: string, o: CallOpts): Promise<SequenceReadiness>;
  upsertProspect(p: ProspectInput, o: CallOpts): Promise<{ externalId: string }>;
  addToSequence(externalId: string, sequenceId: string, o: CallOpts): Promise<void>;
  pauseProspect(externalId: string, sequenceId: string, o: CallOpts): Promise<void>;
  resumeProspect(externalId: string, sequenceId: string, o: CallOpts): Promise<void>;
  /** Stops the sequence for this person for good (they stay in the sequencer's records). */
  removeProspect(externalId: string, sequenceId: string, o: CallOpts): Promise<void>;
  /** For the polling fallback when webhooks aren't arriving. */
  getActivity(externalId: string, since: string, o: CallOpts): Promise<OutreachActivity[]>;
  /** Adds the address to the sequencer's own do-not-contact list, so sequences started there skip it too. */
  blockAddress(email: string, o: CallOpts): Promise<void>;
  /** Registers our webhook address for the events we handle. `headers` are sent back with every delivery. */
  registerWebhook(url: string, headers: Record<string, string>, o: CallOpts): Promise<{ id: string }>;
  /** Whether the registered webhook is delivering (false when the provider paused it after failures). */
  webhookHealthy(id: string, o: CallOpts): Promise<boolean>;
  /**
   * Optional: a sequence's steps, in order. A provider without it has its steps edited in its own app, and the sequence
   * screens say so instead of showing an editor.
   */
  listSteps?(sequenceId: string, o: CallOpts): Promise<SequenceStep[]>;
  /** Optional: replaces a sequence's steps (the whole list, in order). Only offered with listSteps. */
  saveSteps?(sequenceId: string, steps: SequenceStep[], o: CallOpts): Promise<void>;
  /** Optional: creates an empty, paused sequence and returns it. */
  createSequence?(name: string, o: CallOpts): Promise<Sequence>;
}
