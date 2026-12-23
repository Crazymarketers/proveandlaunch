/**
 * Page `/sales/sequences/[id]`. Permission checked on the server: `sales.workspace` (via salesPage). Everyone in sales
 * can open a sequence; only the owner can change it (the editor is read-only for others, and saveSequence refuses them).
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import * as S from "@/products/launch/sales";
import { shell } from "@/platform/business/overview";
import { withTenant } from "@/shared/db/tenant";
import { data, salesPage } from "../../page-guard";
import { SequenceEditorView } from "./SequenceEditorView";

export const metadata: Metadata = { title: "Sequence editor" };

/** Design: Follow-up sequences → Edit (3.15). The steps, in order, and the stop rules that are always on. */
export default async function SequenceEdit({ params }: { params: Promise<{ id: string }> }) {
  const actor = (await salesPage())!;
  const { id } = await params;
  const seqId = decodeURIComponent(id);
  if (!seqId || seqId.length > 200) notFound();
  const [res, sh] = await Promise.all([S.sequenceEditor(actor, seqId), withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "sales" }, (q) => shell(q, actor.tenantId!, actor.userId))]);
  const ed = data(res);
  if (!ed) notFound();
  return <SequenceEditorView ed={ed} readOnly={sh.readOnly} stopRules={S.STOP_RULES.map(([l, d]) => ({ l, d }))} channels={Object.entries(S.CHANNEL_LABEL) as [string, string][]} />;
}
