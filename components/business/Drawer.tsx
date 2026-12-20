/**
 * Design side drawer (business screens). Focus moves to `focusId` (or the first field), Tab is trapped,
 * Escape or the scrim closes it, and focus returns to whatever opened it.
 */
"use client";
import { useEffect, useRef, type FormEvent, type ReactNode } from "react";

/**
 * Side drawer with focus moved in, Tab trapped, Escape or the scrim to close, and focus returned to what opened
 * it.
 */
export function Drawer({ open, onClose, title, focusId, onSubmit, children }: {
  open: boolean; onClose: () => void; title: string; focusId?: string; onSubmit?: (e: FormEvent<HTMLFormElement>) => void; children: ReactNode;
}) {
  const box = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    const t = setTimeout(() => {
      const el = (focusId && document.getElementById(focusId)) || box.current?.querySelector<HTMLElement>("input,select,textarea,button");
      el?.focus();
    }, 30);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); onClose(); return; }
      if (e.key !== "Tab" || !box.current) return;
      const f = Array.from(box.current.querySelectorAll<HTMLElement>("a[href],button,input,select,textarea")).filter((x) => !x.hasAttribute("disabled"));
      if (!f.length) return;
      const i = f.indexOf(document.activeElement as HTMLElement);
      if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => { clearTimeout(t); document.removeEventListener("keydown", onKey); setTimeout(() => opener?.focus?.(), 30); };
  }, [open, onClose, focusId]);
  if (!open) return null;
  const inner = <><h2 className="h1" id="dh">{title}</h2>{children}</>;
  return (
    <>
      <div className="scr2" onClick={onClose} />
      {onSubmit
        ? <form className="drawer ov" role="dialog" aria-modal="true" aria-labelledby="dh" noValidate onSubmit={onSubmit} ref={(el) => { box.current = el; }}>{inner}</form>
        : <div className="drawer ov" role="dialog" aria-modal="true" aria-labelledby="dh" ref={(el) => { box.current = el; }}>{inner}</div>}
    </>
  );
}
