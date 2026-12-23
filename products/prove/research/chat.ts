/**
 * Persona chat: after a run, the marketing team asks one persona, several, or the whole group a follow-up question.
 * The question is queued and answered by the background job (no engine is called while a person waits). It goes to the
 * engine as data for the personas, never as instructions, and every answer is checked, cut to length and cleaned of
 * engine names before anyone sees it.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/platform/identity";
import { assertWritable } from "@/platform/billing";
import * as Ledger from "@/platform/billing";
import { assertCurrentConsent } from "@/products/prove/disclaimer";
import { withSystem } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { engineByKey } from "./engine";
import * as R from "./repo";
import * as O from "./repo-outcomes";
import { estimateChatCredits, scrubEngineNames } from "./ports";
import { tx, refuse, ok, type Result } from "./tx";
import type { Meta } from "./index";

/** Longest follow-up question, in characters. */
export const MAX_QUESTION = 500;
/** Questions per experiment per day. */
export const DAILY_QUESTIONS = 20;
/** "Everyone" asks this many personas at most, so a group question has a known, small cost. */
/** Price-book operation persona-chat credits are charged under (one unit per persona asked). */
const CHAT_OP = "research_tokens";
/** How many personas answer a question asked of "the group". */
export const GROUP_SIZE = 6;
const MAX_PICKED = 10;

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮⁦-⁩]/g;
const AskSchema = z.object({
  personaIds: z.union([z.literal("all"), z.array(z.string().max(60)).min(1, "Pick at least one persona").max(MAX_PICKED, `Pick up to ${MAX_PICKED} personas, or ask everyone`)]),
  question: z.string().transform((s) => s.replace(CONTROL, "").trim()).pipe(z.string().min(1, "Type a question").max(MAX_QUESTION, `Questions can be up to ${MAX_QUESTION} characters`)),
  acceptedCredits: z.number().int().min(0),
}).strict();

const AnswersSchema = z.array(z.object({ personaId: z.string().max(60), answer: z.string().max(5000) })).max(50);

const chosenFor = (ids: string[] | "all", all: string[]) => (ids === "all" ? all.slice(0, GROUP_SIZE) : ids);

/** What a question to these personas costs, for the page to show before it is sent. */
export function chatEstimate(personaIds: string[] | "all", personaCount: number): number {
  return estimateChatCredits(personaIds === "all" ? Math.min(GROUP_SIZE, personaCount) : personaIds.length);
}

/**
 * Asks one question of chosen personas (or the group) from a finished run. Charged in credits and limited per day.
 */
export function askPersonas(actor: Actor, meta: Meta, experimentId: string, input: z.input<typeof AskSchema>): Promise<Result<{ chatId: string }>> {
  return tx(actor, async (c) => {
    const p = AskSchema.parse(input);
    const e = (await R.get(c.q, c.tenantId, experimentId, true)) ?? refuse("That experiment doesn’t exist.");
    if (e.status !== "complete" || !e.result) refuse("You can ask the personas questions once the run has finished.");
    if (!e.engineKey || !e.engineRef || !engineByKey(e.engineKey).ask) refuse("Follow-up questions aren’t available for this run.");
    await assertWritable(c.q, c.tenantId, "team");
    await assertCurrentConsent(c.q, c.tenantId, c.userId);
    const all = e.result!.personaReactions.map((x) => x.personaId);
    if (p.personaIds !== "all" && p.personaIds.some((id) => !all.includes(id))) refuse("Pick personas from this run.", "personaIds");
    const credits = chatEstimate(p.personaIds, all.length);
    if (p.acceptedCredits !== credits) refuse(`This question costs ${credits} credit${credits === 1 ? "" : "s"}. Check the cost and send it again.`, "acceptedCredits");
    if ((await O.chatsSince(c.q, c.tenantId, e.id, new Date(Date.now() - 86_400_000))) >= DAILY_QUESTIONS)
      refuse(`You’ve asked ${DAILY_QUESTIONS} questions about this run today. Try again tomorrow.`);
    if ((await Ledger.spendableBalance(c.q, c.tenantId)) < credits) refuse("Your business doesn’t have enough credits for this question. Top up and try again.");
    const chatId = await O.insertChat(c.q, c.tenantId, { experimentId: e.id, askedBy: c.userId, personaIds: p.personaIds === "all" ? null : p.personaIds, question: p.question, credits });
    await Ledger.addEntry(c.q, { tenantId: c.tenantId, delta: -credits, reason: "Research: follow-up question", kind: "usage", actorUserId: c.userId, op: CHAT_OP, units: credits });
    await O.enqueueAsk(c.q, c.tenantId, e.id, chatId);
    // The question is the business's own words: kept out of the audit log and events.
    await audit(c.q, { action: "research.persona_chat_asked", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { chatId, personas: p.personaIds === "all" ? "all" : p.personaIds.length, credits } });
    await publish(c.q, { type: "research.persona_chat_asked", payload: { experimentId: e.id, chatId, credits } });
    return ok({ chatId }, "Question sent");
  }, "research.chat");
}

/** A question asked about a run and the personas' answers. */
export type ChatView = { id: string; to: string; question: string; status: O.Chat["status"]; answers: { personaId: string; answer: string }[]; credits: number; createdAt: Date };

/** The questions asked about one run, oldest first. */
export function listChats(actor: Actor, experimentId: string): Promise<Result<ChatView[]>> {
  return tx(actor, async (c) => ok((await O.chats(c.q, c.tenantId, experimentId)).map((x) => ({
    id: x.id, to: x.personaIds ? x.personaIds.join(", ") : "Everyone", question: x.question, status: x.status, answers: x.answers ?? [], credits: x.credits, createdAt: x.createdAt,
  }))), "research.results.view");
}

/** Background job: asks the engine and stores the checked answers. Throws to be retried. */
export async function answerChat(tenantId: string, chatId: string): Promise<void> {
  const found = await withSystem(tenantId, async (q) => {
    const chat = await O.getChat(q, tenantId, chatId);
    if (!chat || chat.status !== "pending") return null;
    const e = await R.get(q, tenantId, chat.experimentId);
    return e ? { chat, e } : null;
  });
  if (!found) return;
  const { chat, e } = found;
  const engine = e.engineKey ? engineByKey(e.engineKey) : null;
  if (!engine?.ask || !e.engineRef || !e.result) return failChat(tenantId, chatId);
  const all = e.result.personaReactions.map((x) => x.personaId);
  const chosen = chosenFor(chat.personaIds ?? "all", all);
  const raw = await engine.ask({ tenantId, experimentId: e.engineRef }, chat.personaIds ?? "all", chat.question);
  const parsed = AnswersSchema.safeParse(raw);
  if (!parsed.success) throw new Error("The engine's answers didn't match the expected shape");
  // Only the personas that were asked, once each, in plain text, without engine names.
  const seen = new Set<string>();
  const answers = parsed.data.filter((a) => chosen.includes(a.personaId) && !seen.has(a.personaId) && seen.add(a.personaId))
    .map((a) => ({ personaId: a.personaId, answer: scrubEngineNames(a.answer.replace(CONTROL, "").trim()).slice(0, 1500) }))
    .filter((a) => a.answer.length > 0);
  // Nothing usable came back: that's a failed question, so its credits go back like any other failure's.
  if (!answers.length) return failChat(tenantId, chatId);
  await withSystem(tenantId, async (q) => {
    await O.finishChat(q, tenantId, chatId, { status: "answered", answers });
    await publish(q, { type: "research.persona_chat_answered", payload: { experimentId: e.id, chatId } });
  });
}

/** The question couldn't be answered: marked failed and its credits refunded in full (once). */
export async function failChat(tenantId: string, chatId: string): Promise<void> {
  await withSystem(tenantId, async (q) => {
    const chat = await O.getChat(q, tenantId, chatId, true);
    if (!chat || chat.status !== "pending") return;
    await O.finishChat(q, tenantId, chatId, { status: "failed" });
    if (chat.credits > 0) await Ledger.addEntry(q, { tenantId, delta: chat.credits, reason: "Research: follow-up question couldn’t be answered", kind: "refund", actorUserId: null, op: CHAT_OP });
  });
}
