"use client";
/**
 * `useRun()`: runs a server action from a client component and shows its result as a toast, with a pending flag.
 */

import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { useToast } from "@/components/ui/Toast";

type Result = { ok: true; message: string; data?: Record<string, unknown> } | { ok: false; error: string; field?: string };

/**
 * Runs a console server action, shows the result as a toast (with Undo when given) and refreshes the
 * server-rendered data. Returns the error text so a dialog can stay open and show it.
 */
export function useRun() {
  const toast = useToast();
  const router = useRouter();
  const [pending, start] = useTransition();
  async function run(p: Promise<Result>, opts: { undo?: (r: Extract<Result, { ok: true }>) => Promise<Result>; onOk?: (r: Extract<Result, { ok: true }>) => void; onFail?: (r: Extract<Result, { ok: false }>) => void } = {}): Promise<string | void> {
    let r: Result;
    try { r = await p; } catch { toast("That didn’t go through. Nothing was changed. Try again."); return "That didn’t go through. Nothing was changed. Try again."; }
    if (!r.ok) { opts.onFail?.(r); return r.error; }
    const okR = r;
    opts.onOk?.(okR);
    toast(okR.message, opts.undo ? async () => {
      let u: Result;
      try { u = await opts.undo!(okR); } catch { u = { ok: false, error: "We couldn’t undo that. Nothing else changed. Try again from the page." }; }
      start(() => router.refresh());
      if (!u.ok) { toast(u.error); return false; } // keep the error on screen instead of “Undone”
      return true;
    } : undefined);
    start(() => router.refresh());
  }
  /** For actions without a dialog: shows errors as a toast. */
  async function fire(p: Promise<Result>, opts?: Parameters<typeof run>[1]) {
    const err = await run(p, opts);
    if (err) toast(err);
  }
  return { run, fire, pending };
}
