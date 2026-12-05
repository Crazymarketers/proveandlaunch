"use client";
/**
 * Accessible confirm dialog (client) with an optional "type the name to confirm" field, used before destructive
 * actions.
 */

import { useEffect, useRef, useState } from "react";

/** What the dialog asks and how it confirms. */
export type ConfirmOptions = {
  title: string;
  description: string;
  verb: string;                 // button label, verb-first ("Suspend business")
  danger?: boolean;
  needReason?: boolean;         // "Reason (saved in the audit log)"
  typeToConfirm?: string;       // "Type “X” to confirm"
};

/**
 * Design modal for destructive or sensitive actions. Focus starts on Cancel, Tab is trapped,
 * Escape closes, and focus returns to the button that opened it.
 */
export function ConfirmDialog({ open, options, onCancel, onConfirm }: {
  open: boolean;
  options: ConfirmOptions | null;
  onCancel: () => void;
  onConfirm: (reason: string) => Promise<string | void> | string | void; // return an error message to keep it open
}) {
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const modal = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  // Start each opening with a clean form (adjusting state during render, not in an effect).
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) { setReason(""); setTyped(""); setError(""); setBusy(false); }
  }

  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement;
    const t = setTimeout(() => modal.current?.querySelector<HTMLElement>(".cancel")?.focus(), 30);
    return () => {
      clearTimeout(t);
      const el = opener.current as HTMLElement | null;
      setTimeout(() => el?.focus?.(), 30);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); onCancel(); return; }
      if (e.key !== "Tab" || !modal.current) return;
      const f = Array.from(modal.current.querySelectorAll<HTMLElement>("button,input,select,textarea")).filter((x) => !x.hasAttribute("disabled"));
      if (!f.length) return;
      const i = f.indexOf(document.activeElement as HTMLElement);
      if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onCancel]);

  if (!open || !options) return null;
  const o = options;

  const confirm = async () => {
    if (o.needReason && !reason.trim()) { setError("Add a short reason. It’s saved in the audit log."); return; }
    if (o.typeToConfirm && typed.trim() !== o.typeToConfirm) { setError(`Type “${o.typeToConfirm}” exactly to confirm.`); return; }
    setBusy(true);
    const err = await onConfirm(reason.trim());
    setBusy(false);
    if (typeof err === "string" && err) setError(err);
  };

  return (
    <div className="scrim">
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="cf-title" ref={modal}>
        <div className="modal-h"><h3 className="h1" id="cf-title">{o.title}</h3></div>
        <div className="modal-b">
          <p className="small">{o.description}</p>
          {o.needReason && (
            <div className="field">
              <label htmlFor="cfr">Reason (saved in the audit log)</label>
              <input id="cfr" className="input" autoComplete="off" maxLength={500} value={reason} onChange={(e) => { setReason(e.target.value); setError(""); }} />
            </div>
          )}
          {o.typeToConfirm && (
            <div className="field">
              <label htmlFor="cft">Type “{o.typeToConfirm}” to confirm</label>
              <input id="cft" className="input" autoComplete="off" spellCheck={false} value={typed} onChange={(e) => { setTyped(e.target.value); setError(""); }} />
            </div>
          )}
          {error && <p className="ferr" role="alert">{error}</p>}
        </div>
        <div className="modal-f">
          <button type="button" className="btn ghost cancel" onClick={onCancel}>Cancel</button>
          <button type="button" className={"btn " + (o.danger ? "danger" : "lime")} onClick={confirm} disabled={busy} aria-busy={busy}>{o.verb}</button>
        </div>
      </div>
    </div>
  );
}

/** Small hook so a screen can open the dialog with options and await the reason. */
export function useConfirm() {
  const [state, setState] = useState<{ options: ConfirmOptions; run: (reason: string) => Promise<string | void> } | null>(null);
  return {
    ask: (options: ConfirmOptions, run: (reason: string) => Promise<string | void>) => setState({ options, run }),
    dialog: (
      <ConfirmDialog
        open={!!state}
        options={state?.options ?? null}
        onCancel={() => setState(null)}
        onConfirm={async (reason) => {
          const err = await state!.run(reason);
          if (!err) setState(null);
          return err;
        }}
      />
    ),
  };
}
