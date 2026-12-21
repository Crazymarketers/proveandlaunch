/** Deletes one research file after a named confirmation. The server checks who may (uploader, owner or marketing lead). */
"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { deleteMediaAction } from "@/app/marketing/research/actions";

/** Delete button for one research file, with a named confirmation; the server decides who may delete. */
export function DeleteFile({ assetId, label }: { assetId: string; label: string }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  return (
    <>
      <button type="button" className="btn ghost sm" onClick={() => setOpen(true)}>Delete<span className="sr-only"> {label}</span></button>
      <ConfirmDialog open={open} onCancel={() => setOpen(false)}
        options={{ title: `Delete this ${label.split(" ")[0].toLowerCase()}?`, description: `${label}. It is removed for good. Experiments already finished keep their results; a draft that uses it will ask for it again.`, verb: "Delete file", danger: true }}
        onConfirm={async () => {
          const r = await deleteMediaAction(assetId).catch(() => ({ ok: false as const, error: "That didn’t go through. Try again." }));
          if (!r.ok) return r.error;
          setOpen(false); router.refresh();
        }} />
    </>
  );
}
