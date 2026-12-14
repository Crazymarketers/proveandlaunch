"use client";
/**
 * A console form in a modal (client): title, fields passed as children, one verb-first button, and the server's error
 * shown in place so nothing typed is lost. Focus starts on the first field that can be used (or the heading), Tab stays
 * inside, Escape closes unless a save is running, and focus goes back to the button that opened it. When the error names
 * a field, that input is marked invalid and focused. Used by the SMS gateway screens, which each have several small forms.
 */

import { useEffect, useRef, useState, type ReactNode } from "react";

/** Two columns where the dialog is wide enough, one on a phone: for short fields side by side. */
export const FIELDS_GRID = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: 16 } as const;

/** What a submit can return: nothing (close), an error, or an error tied to the input with that `name`. */
export type FormError = string | { error: string; field?: string } | void;

type Result = { ok: true; message: string } | { ok: false; error: string; field?: string };
type Run = (p: Promise<Result>, opts: { onOk?: () => void; onFail?: (r: { error: string; field?: string }) => void }) => Promise<string | void>;

/** Runs a server action through useRun's `run` and keeps the field the server named, for FormDialog. */
export async function runForm(run: Run, p: Promise<Result>, onOk: () => void): Promise<FormError> {
  let field: string | undefined;
  const error = await run(p, { onOk, onFail: (r) => { field = r.field; } });
  return error ? { error, field } : undefined;
}

/** Renders the dialog. */
export function FormDialog({ eyebrow, title, verb, danger, onClose, onSubmit, children, wide, cancelLabel = "Cancel", hideCancel }: {
  eyebrow?: string; title: string; verb: string; danger?: boolean; wide?: boolean; cancelLabel?: string;
  /** For a dialog with one way out (a secret shown once): Escape still closes it. */
  hideCancel?: boolean;
  onClose: () => void; onSubmit: () => Promise<FormError>; children: ReactNode;
}) {
  const box = useRef<HTMLFormElement>(null);
  const busyRef = useRef(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const t = setTimeout(() => (box.current?.querySelector<HTMLElement>("input:not([disabled]),select:not([disabled]),textarea:not([disabled])")
      ?? box.current?.querySelector<HTMLElement>("#fd-h"))?.focus(), 30);
    // If the opener is gone (one dialog handing off to another), focus nothing in particular rather than the page body.
    return () => { clearTimeout(t); setTimeout(() => { if (opener?.isConnected) opener.focus(); }, 30); };
  }, []);
  // On the document, not the dialog: the submit button is disabled while saving, which drops focus to the page, and
  // Tab must still work then. Escape is ignored while saving, so what was typed isn't thrown away mid-save.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); if (!busyRef.current) onClose(); return; }
      if (e.key !== "Tab" || !box.current) return;
      const f = Array.from(box.current.querySelectorAll<HTMLElement>("button,input,select,textarea")).filter((x) => !x.hasAttribute("disabled"));
      if (!f.length) return;
      const i = f.indexOf(document.activeElement as HTMLElement);
      if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && (i === -1 || i === f.length - 1)) { e.preventDefault(); f[0].focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  const mark = (field?: string) => {
    box.current?.querySelectorAll("[aria-invalid=true]").forEach((x) => { x.removeAttribute("aria-invalid"); x.removeAttribute("aria-describedby"); });
    // The server names a field like "markups.0.pct"; match the input with that name, or its first part.
    const el = field && (box.current?.querySelector<HTMLElement>(`[name="${CSS.escape(field)}"]`) ?? box.current?.querySelector<HTMLElement>(`[name="${CSS.escape(field.split(".")[0])}"]`));
    if (el) { el.setAttribute("aria-invalid", "true"); el.setAttribute("aria-describedby", "fd-e"); el.focus(); }
    else setTimeout(() => document.getElementById("fd-e")?.scrollIntoView({ block: "nearest" }), 0);
  };
  const go = async (e: React.FormEvent) => {
    e.preventDefault();
    busyRef.current = true; setBusy(true); setErr("");
    let r: FormError;
    try { r = await onSubmit(); }
    catch { r = "That didn’t go through. Nothing was changed. Try again."; }
    finally { busyRef.current = false; setBusy(false); }
    if (!r) return;
    const x = typeof r === "string" ? { error: r } : r;
    setErr(x.error);
    mark(x.field);
  };
  return (
    <div className="scrim">
      <form className={"modal" + (wide ? " wide" : "")} role="dialog" aria-modal="true" aria-labelledby="fd-h" ref={box} onSubmit={go} noValidate>
        <div className="modal-h"><div className="stack s4">{eyebrow && <span className="eyebrow">{eyebrow}</span>}<h3 className="h1" id="fd-h" tabIndex={-1}>{title}</h3></div></div>
        <div className="modal-b">
          {children}
          {err && <p className="ferr" id="fd-e" role="alert">{err}</p>}
        </div>
        <div className="modal-f">
          {!hideCancel && <button type="button" className="btn ghost cancel" onClick={onClose} disabled={busy}>{cancelLabel}</button>}
          <button type="submit" className={"btn " + (danger ? "danger" : "lime")} disabled={busy} aria-busy={busy}>{verb}</button>
        </div>
      </form>
    </div>
  );
}
