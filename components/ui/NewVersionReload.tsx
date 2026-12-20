/**
 * Reloads the page when the app has been updated under it.
 *
 * Why: every deploy gives server actions new ids. A page opened before a deploy still sends the old ids, and the
 * server answers "Server Action unavailable" (409) or "not found" (404). Each screen then showed its own "That didn't
 * go through" and the button stayed active, so pressing it again failed the same way (live test 2026-12-11: Approve
 * focus group). Here we spot that answer once, for every screen, say plainly what is happening and load the new
 * version. Nothing was saved by the failed call, so reloading loses nothing the server had.
 */
"use client";
import { useEffect, useState } from "react";

const KEY = "pal:new-version-reload";
/** Don't reload again within this long: if the new version still refuses, the screen's own error shows instead. */
const AGAIN_AFTER_MS = 60_000;
const DELAY_MS = 1200;

/** True when this answer means the page is older than the server: a server action the server no longer has. */
export function isStaleActionResponse(status: number, isAction: boolean, body: string): boolean {
  if (!isAction) return false;
  if (status === 409) return true;
  return status === 404 && /server action/i.test(body);
}

/** True when the request is a Next.js server action call (it carries the Next-Action header). */
export function isActionRequest(init?: RequestInit): boolean {
  const h = init?.headers;
  if (!h) return false;
  if (typeof Headers !== "undefined" && h instanceof Headers) return h.has("next-action");
  if (Array.isArray(h)) return h.some(([k]) => k.toLowerCase() === "next-action");
  return Object.keys(h).some((k) => k.toLowerCase() === "next-action");
}

/** Whether we may reload now (not within a minute of the last time), and notes that we are. */
export function mayReload(now: number, store: Pick<Storage, "getItem" | "setItem">): boolean {
  const last = Number(store.getItem(KEY) ?? 0);
  if (now - last < AGAIN_AFTER_MS) return false;
  store.setItem(KEY, String(now));
  return true;
}

/** Offers a reload when a newer version of the app has been deployed, so people don't keep using stale pages. */
export function NewVersionReload() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const original = window.fetch;
    let done = false;
    window.fetch = async (input, init) => {
      const res = await original(input, init);
      if (!done && isActionRequest(init) && (res.status === 409 || res.status === 404)) {
        const body = await res.clone().text().catch(() => "");
        if (isStaleActionResponse(res.status, true, body) && mayReload(Date.now(), window.sessionStorage)) {
          done = true;
          setShow(true);
          setTimeout(() => window.location.reload(), DELAY_MS);
        }
      }
      return res;
    };
    return () => { window.fetch = original; };
  }, []);
  if (!show) return null;
  return (
    <div role="status" aria-live="polite" className="notice" style={{ position: "fixed", left: 16, right: 16, bottom: 16, zIndex: 1000, maxWidth: 520, margin: "0 auto" }}>
      <span className="grow">Prove and Launch was just updated. Loading the new version, then try that again.</span>
    </div>
  );
}
