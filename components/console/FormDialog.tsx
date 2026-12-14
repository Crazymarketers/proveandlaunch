"use client";
/**
 * A console form in a modal (client): title, fields passed as children, one verb-first button, and the server's error
 * shown in place so nothing typed is lost. Focus starts on the first field, Tab stays inside, Escape closes, and focus
 * goes back to the button that opened it. Used by the SMS gateway screens, which each have several small forms.
 */

import { useEffect, useRef, useState, type ReactNode } from "react";

/** Two columns where the dialog is wide enough, one on a phone: for short fields side by side. */
export const FIELDS_GRID = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: 16 } as const;

/** Renders the dialog. `onSubmit` returns an error message to keep it open, or nothing to close it. */
export function FormDialog({ eyebrow, title, verb, danger, onClose, onSubmit, children, wide }: {
  eyebrow?: string; title: string; verb: string; danger?: boolean; wide?: boolean;
  onClose: () => void; onSubmit: () => Promise<string | void>; children: ReactNode;
}) {
  const box = useRef<HTMLFormElement>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const t = setTimeout(() => box.current?.querySelector<HTMLElement>("input,select,textarea,button:not(.cancel)")?.focus(), 30);
    return () => { clearTimeout(t); setTimeout(() => opener?.focus?.(), 30); };
  }, []);
  // On the document, not the dialog: the submit button is disabled while saving, which drops focus to the page, and
  // Escape and Tab must still work then.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); onClose(); return; }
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
  const go = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr("");
    const fail = await onSubmit();
    setBusy(false);
    if (fail) setErr(fail);
  };
  return (
    <div className="scrim">
      <form className={"modal" + (wide ? " wide" : "")} role="dialog" aria-modal="true" aria-labelledby="fd-h" ref={box} onSubmit={go} noValidate>
        <div className="modal-h"><div className="stack s4">{eyebrow && <span className="eyebrow">{eyebrow}</span>}<h3 className="h1" id="fd-h">{title}</h3></div></div>
        <div className="modal-b">
          {children}
          {err && <p className="ferr" role="alert">{err}</p>}
        </div>
        <div className="modal-f">
          <button type="button" className="btn ghost cancel" onClick={onClose}>Cancel</button>
          <button type="submit" className={"btn " + (danger ? "danger" : "lime")} disabled={busy} aria-busy={busy}>{verb}</button>
        </div>
      </form>
    </div>
  );
}
