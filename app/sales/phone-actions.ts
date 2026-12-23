/**
 * The rep's own phone line (their RingCentral). Each action checks the sales workspace permission here and again in
 * the module. A click-to-call only ever dials the number on a lead the rep can open, never a number from the browser.
 */
"use server";
import { revalidatePath } from "next/cache";
import * as S from "@/products/launch/sales";
import { phoneLine, CallOptedOut, CallBlocked } from "@/platform/integrations";
import { ForbiddenError } from "@/platform/identity/errors";
import { can } from "@/platform/identity/permissions";
import { asActor } from "@/shared/security/guard";
import { requireActor } from "@/shared/security/request-context";

type Out = { ok: true; message: string } | { ok: false; error: string };

async function seller() {
  const a = await requireActor("business.read_own", { signIn: "/sign-in" });
  return can(a, "sales.workspace", { tenantId: a.tenantId }) ? a : null;
}
const NOPE: Out = { ok: false, error: "Only salespeople and the owner can do this." };

function friendly(e: unknown, fallback: string): Out {
  if (e instanceof CallOptedOut) return { ok: false, error: "They asked not to be contacted, so we didn’t call." };
  if (e instanceof CallBlocked) return { ok: false, error: e.message };
  if (e instanceof ForbiddenError) return NOPE;
  const kind = (e as { kind?: string })?.kind;
  if (kind === "auth") return { ok: false, error: "Your RingCentral sign-in has ended. Reconnect it in Your settings, then try again." };
  if (kind === "rate_limited" || kind === "circuit_open") return { ok: false, error: "RingCentral is busy right now. Wait a minute and try again." };
  if (kind === "timeout" || kind === "server") return { ok: false, error: "RingCentral didn’t answer. Nothing was dialled. Try again in a moment." };
  if (e instanceof Error && /own RingCentral numbers|Connect your RingCentral/.test(e.message)) return { ok: false, error: e.message + "." };
  return { ok: false, error: fallback };
}

/** Rings the rep's RingCentral phone or app first; when they pick up, RingCentral dials the lead. */
export async function callLead(i: { leadId: string }): Promise<Out> {
  const a = await seller();
  if (!a) return NOPE;
  // The owner can switch calls off for one person (Calls service); placeCall refuses too.
  if (!can(a, "calls.make", { tenantId: a.tenantId })) return { ok: false, error: "Calls aren’t turned on for you. Ask your owner if you need them." };
  const d = await S.leadDetail(a, String(i.leadId ?? ""));
  if (!d.ok || !d.data) return { ok: false, error: "That lead isn’t yours to call, or it no longer exists." };
  if (d.data.optedOut) return { ok: false, error: "They asked not to be contacted, so we didn’t call." };
  const phone = S.toE164(d.data.lead.phone);
  if (!phone) return { ok: false, error: "This lead has no phone number yet." };
  try {
    await asActor(a, (q) => phoneLine.placeCall(q, a, { leadId: d.data!.lead.id, to: phone }));
  } catch (e) { return friendly(e, "The call didn’t start. Nothing was dialled. Try again."); }
  revalidatePath(`/sales/leads/${d.data.lead.id}`);
  return { ok: true, message: `Your RingCentral phone is ringing. Pick up and we’ll dial ${d.data.lead.name}.` };
}

/** Chooses which of your RingCentral numbers rings first (sales.workspace). */
export async function setRingFrom(i: { number: string }): Promise<Out> {
  const a = await seller();
  if (!a) return NOPE;
  try { await asActor(a, (q) => phoneLine.setRingFrom(q, a, String(i.number ?? "").slice(0, 20))); }
  catch (e) { return friendly(e, "That number wasn’t saved. Try again."); }
  revalidatePath("/sales/settings");
  return { ok: true, message: "Calls will ring that number first." };
}

/** Disconnects your own RingCentral line (sales.workspace). */
export async function disconnectPhone(): Promise<Out> {
  const a = await seller();
  if (!a) return NOPE;
  try { await asActor(a, (q) => phoneLine.disconnect(q, a)); }
  catch (e) { return friendly(e, "RingCentral wasn’t disconnected. Try again."); }
  revalidatePath("/sales", "layout");
  return { ok: true, message: "RingCentral is disconnected. Calls you make there no longer show up here." };
}
