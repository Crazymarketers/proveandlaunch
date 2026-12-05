"use client";
/**
 * Toasts (client): a provider, `useToast()`, and toasts with an optional undo.
 */

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

/** An undo returns false (or throws) when it didn’t go through, so the toast never says “Undone” for a failed undo. */
type Undo = () => void | boolean | Promise<void | boolean>;
type Flash = (message: string, undo?: Undo) => void;
const Ctx = createContext<Flash>(() => {});
/** The toast API: show a message, optionally with an undo. */
export const useToast = () => useContext(Ctx);

/**
 * Design `.toast`, with Undo for 8 seconds when the action can be undone, 3.2 seconds otherwise.
 * The timer pauses while the pointer or keyboard focus is on the toast (WCAG 2.2.1), so Undo stays reachable.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [msg, setMsg] = useState<string>("");
  const undoRef = useRef<Undo | null>(null);
  const [hasUndo, setHasUndo] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const span = useRef(3200);

  const arm = useCallback((ms: number) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { undoRef.current = null; setMsg(""); setHasUndo(false); }, ms);
  }, []);
  const pause = () => { if (timer.current) clearTimeout(timer.current); timer.current = null; };
  const resume = () => { if (!timer.current) arm(span.current); };

  const flash = useCallback<Flash>((m, undo) => {
    undoRef.current = undo ?? null;
    setHasUndo(!!undo);
    setMsg(m);
    span.current = undo ? 8000 : 3200;
    arm(span.current);
  }, [arm]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  return (
    <Ctx.Provider value={flash}>
      {children}
      <div aria-live="polite">
        {msg && (
          <div className="toast" onMouseEnter={pause} onMouseLeave={resume} onFocus={pause} onBlur={resume}>
            {msg}
            {hasUndo && (
              <button className="btn lime sm" type="button" onClick={async () => {
                const f = undoRef.current; undoRef.current = null;
                setHasUndo(false);
                let done = true;
                try { if (f) done = (await f()) !== false; } catch { done = false; flash("We couldn’t undo that. Nothing else changed. Try again from the page."); }
                if (done) flash("Undone");
              }}>Undo</button>
            )}
          </div>
        )}
      </div>
    </Ctx.Provider>
  );
}
