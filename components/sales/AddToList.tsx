"use client";
/**
 * "Add to a list" control and hook (client), shared by prospect search and company pages.
 */

import { useState, type FormEvent } from "react";
import { Drawer } from "@/components/business/Drawer";
import { Field } from "@/components/ui/Field";
import { useRun } from "@/components/console/useRun";
import { addToList } from "@/app/sales/actions";

/** "Add to a list": pick one of your lists or name a new one. Adding someone twice does nothing. */
export function useAddToList(lists: { id: string; name: string }[]) {
  const { run, pending } = useRun();
  const [items, setItems] = useState<{ contactIds?: string[]; companyIds?: string[]; label: string; done?: () => void } | null>(null);
  const [listId, setListId] = useState(lists[0]?.id ?? "new");
  const [name, setName] = useState("");
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!items) return;
    if (listId === "new" && !name.trim()) { setErr({ field: "newList", msg: "Name the list." }); return; }
    setErr(null);
    await run(addToList({ listId: listId === "new" ? undefined : listId, newList: listId === "new" ? name : undefined, contactIds: items.contactIds ?? [], companyIds: items.companyIds ?? [] }),
      { onOk: () => { items.done?.(); setItems(null); setName(""); }, onFail: (r) => setErr({ field: r.field, msg: r.error }) });
  }

  const drawer = (
    <Drawer open={!!items} onClose={() => setItems(null)} title={`Add ${items?.label ?? ""} to a list`} onSubmit={submit}>
      <Field label="List" id="atl-list">
        {(p) => <select {...p} className="select" value={listId} onChange={(e) => setListId(e.target.value)}>
          {lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          <option value="new">New list…</option>
        </select>}
      </Field>
      {listId === "new" && (
        <Field label="New list name" id="atl-name" error={err?.field === "newList" ? err.msg : undefined}>
          {(p) => <input {...p} className="input" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="Texas dental clinics, 10–50 staff" />}
        </Field>
      )}
      {err && err.field !== "newList" && <p className="ferr" role="alert">{err.msg}</p>}
      <div className="row">
        <button type="submit" className="btn lime" disabled={pending}>{pending ? "Adding…" : "Add to list"}</button>
        <button type="button" className="btn ghost" onClick={() => setItems(null)}>Cancel</button>
      </div>
    </Drawer>
  );
  return { open: setItems, drawer };
}
