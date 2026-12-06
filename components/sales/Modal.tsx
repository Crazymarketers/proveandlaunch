"use client";
/**
 * The design's modal frame (scrim, header with eyebrow and title, scrolling body, footer), shared by the sales dialogs
 * (AI auto follow-up, Text, Remind me). Focus moves into it, Tab is trapped, Escape closes, and focus returns to the
 * button that opened it.
 */

import { useEffect, useId, useRef, type ReactNode } from "react";

/** One sales dialog. `width` is the design's max width; `foot` is the left side of the footer. */
export function Modal({ open, onClose, eyebrow, title, width = 640, foot, actions, children }: {
  open: boolean; onClose: () => void; eyebrow: string; title: string; width?: number; foot?: ReactNode; actions: ReactNode; children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    const t = setTimeout(() => box.current?.querySelector<HTMLElement>("input,textarea,button:not(.iconbtn)")?.focus(), 30);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); onClose(); return; }
      if (e.key !== "Tab" || !box.current) return;
      const f = Array.from(box.current.querySelectorAll<HTMLElement>("button,input,select,textarea,a[href]")).filter((x) => !x.hasAttribute("disabled"));
      if (!f.length) return;
      const i = f.indexOf(document.activeElement as HTMLElement);
      if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => { clearTimeout(t); document.removeEventListener("keydown", onKey); setTimeout(() => opener?.focus?.(), 30); };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="scrim">
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby={id} ref={box} style={{ maxWidth: width, width: "calc(100% - 32px)" }}>
        <div className="modal-h">
          <div className="stack s4"><span className="eyebrow">{eyebrow}</span><h3 className="h1" id={id}>{title}</h3></div>
          <button type="button" className="iconbtn" aria-label="Close" onClick={onClose}>
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" fill="none" /></svg>
          </button>
        </div>
        <div className="modal-b" style={{ maxHeight: "68vh", overflow: "auto" }}>{children}</div>
        <div className="modal-f">{foot ?? <span />}<span className="row" style={{ gap: 8 }}>{actions}</span></div>
      </div>
    </div>
  );
}
