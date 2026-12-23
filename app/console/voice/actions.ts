/**
 * Server actions for the console's Voice network page. Each checks `platform.voice.manage` on the server before the
 * command runs; the command checks again and writes its audit entry in the same transaction.
 */
"use server";
import { revalidatePath } from "next/cache";
import { VoiceCommands as V } from "@/products/voice/voice";
import { requireActor, requestMeta } from "@/shared/security/request-context";

type Cmd<I, R> = (actor: Awaited<ReturnType<typeof requireActor>>, meta: V.Meta, input: I) => Promise<R>;
function action<I, R>(cmd: Cmd<I, R>) {
  return async (input: I): Promise<R> => {
    const actor = await requireActor("platform.voice.manage");
    const r = await cmd(actor, await requestMeta(), input);
    revalidatePath("/console/voice");
    return r;
  };
}

/** Adds or edits a trunk to a telco or carrier. */
export async function saveTrunk(i: Parameters<typeof V.saveTrunk>[2]) { return action(V.saveTrunk)(i); }
/** Moves a trunk to testing, live, paused or retired. */
export async function setTrunkStatus(i: Parameters<typeof V.setTrunkStatus>[2]) { return action(V.setTrunkStatus)(i); }
/** Checks a carrier's rate file and holds it pending. */
export async function uploadRateDeck(i: Parameters<typeof V.uploadRateDeck>[2]) { return action(V.uploadRateDeck)(i); }
/** Accepts or rejects a pending rate deck. */
export async function decideRateDeck(i: Parameters<typeof V.decideRateDeck>[2]) { return action(V.decideRateDeck)(i); }
/** Sets how calls to one prefix pick trunks. */
export async function setRouteRule(i: Parameters<typeof V.setRouteRule>[2]) { return action(V.setRouteRule)(i); }
/** Puts a prefix back to least cost. */
export async function removeRouteRule(i: Parameters<typeof V.removeRouteRule>[2]) { return action(V.removeRouteRule)(i); }
/** Adds or renames a customer price list. */
export async function savePriceList(i: Parameters<typeof V.savePriceList>[2]) { return action(V.savePriceList)(i); }
/** Sets one sell price (refused below cost). */
export async function setPrice(i: Parameters<typeof V.setPrice>[2]) { return action(V.setPrice)(i); }
/** Takes a prefix off a price list. */
export async function removePrice(i: Parameters<typeof V.removePrice>[2]) { return action(V.removePrice)(i); }
/** Records an exchange rate. */
export async function setFxRate(i: Parameters<typeof V.setFxRate>[2]) { return action(V.setFxRate)(i); }
/** Adds numbers bought from a carrier. */
export async function addNumbers(i: Parameters<typeof V.addNumbers>[2]) { return action(V.addNumbers)(i); }
/** Gives a number to a business, or takes it back. */
export async function assignNumber(i: Parameters<typeof V.assignNumber>[2]) { return action(V.assignNumber)(i); }
/** Sets a business's voice limits. */
export async function setLimits(i: Parameters<typeof V.setLimits>[2]) { return action(V.setLimits)(i); }
/** Shows which trunks a call to a number would try. */
export async function testRoute(i: Parameters<typeof V.testRoute>[2]) { return action(V.testRoute)(i); }
