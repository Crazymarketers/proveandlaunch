"use client";
/**
 * The design's error state: what couldn't load, that nothing was lost, Try again and Copy error details.
 */

import { Button } from "./Button";
import { useToast } from "./Toast";

/** Design copy: "We couldn’t load …", "Nothing was lost…", Try again, Copy error details. */
export function ErrorState({ what, reference, onRetry }: { what: string; reference?: string; onRetry: () => void }) {
  const toast = useToast();
  const copy = async () => {
    const text = `Reference ${reference ?? "PC-" + Date.now()} · ${what} · ${new Date().toISOString()}`;
    try { await navigator.clipboard.writeText(text); toast("Error details copied"); }
    catch { toast("Couldn’t copy. The reference is " + (reference ?? "shown above")); }
  };
  return (
    <section className="panel empty" role="alert">
      <h2 className="h2">We couldn’t load {what}</h2>
      <span className="small" style={{ maxWidth: 440 }}>Nothing was lost. Check your connection and try again, or copy the details for support.</span>
      <div className="row">
        <Button variant="lime" onClick={onRetry}>Try again</Button>
        <Button variant="ghost" onClick={copy}>Copy error details</Button>
      </div>
    </section>
  );
}
