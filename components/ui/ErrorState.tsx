"use client";
/**
 * The design's error state: what couldn't load, that nothing was lost, Try again and Copy error details.
 * Given the error itself, it also sends a short report to the problem list (/api/ops/report) for errors that happened
 * in the browser. Server errors (they carry a digest) were already recorded on the server, so they aren't sent twice.
 */

import { useEffect } from "react";
import { Button } from "./Button";
import { useToast } from "./Toast";

/** Design copy: "We couldn’t load …", "Nothing was lost…", Try again, Copy error details. */
export function ErrorState({ what, reference, onRetry, error }: { what: string; reference?: string; onRetry: () => void; error?: Error & { digest?: string } }) {
  const toast = useToast();
  useEffect(() => { if (error && !error.digest) reportBrowserError(error); }, [error]);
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

/** Sends one browser error to the problem list. Best effort: never throws, never retries. The server cleans it. */
export function reportBrowserError(error: Error) {
  try {
    const body = JSON.stringify({ errorType: String(error.name || "Error").slice(0, 100), message: String(error.message || "").slice(0, 1000), area: window.location.pathname.slice(0, 500) });
    void fetch("/api/ops/report", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true }).catch(() => {});
  } catch { /* reporting must never break the error screen */ }
}
