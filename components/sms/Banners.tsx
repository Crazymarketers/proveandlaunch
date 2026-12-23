/**
 * Banners from the platform above every SMS page (BetaSMS spec phase 4a, migration 0099): a problem affecting delivery,
 * news, or an offer. The server picks which banners this business sees (messaging.my_banners()); this only shows them.
 *
 * News and offers can be hidden for this browser (remembered by banner id in localStorage, nothing sent anywhere); a
 * delivery problem can't be hidden while it lasts, because it explains why texts are slow. The text is shown as
 * plain text; a link inside SMS opens in place, an https link elsewhere opens in a new tab without our page behind it.
 */
"use client";
import { useSyncExternalStore } from "react";
import Link from "next/link";
import type { BannerView } from "@/products/messaging/messaging/notices";

const KEY = "sms.hidden-banners";
const STYLE: Record<BannerView["tone"], [string, string]> = { issue: ["alert", "Delivery problem"], info: ["", "News"], promo: ["lime", "Offer"] };

/** Re-renders when the hidden list changes, in this tab (the event hide() sends) or another. */
function subscribe(cb: () => void) {
  window.addEventListener("storage", cb);
  return () => window.removeEventListener("storage", cb);
}

/** Shows the banners passed in, minus any this browser hid. */
export function Banners({ banners }: { banners: BannerView[] }) {
  // Read from localStorage after hydration (the server renders every banner), and again when another tab hides one.
  const raw = useSyncExternalStore(subscribe, () => localStorage.getItem(KEY) ?? "[]", () => "[]");
  let hidden: string[] = [];
  try { hidden = JSON.parse(raw); } catch { hidden = []; }
  const hide = (id: string) => {
    try { localStorage.setItem(KEY, JSON.stringify([...hidden, id].slice(-50))); } catch { /* private mode: nothing to remember */ }
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
  };
  const shown = banners.filter((b) => b.tone === "issue" || !hidden.includes(b.id));
  if (!shown.length) return null;
  return (
    <div className="stack" style={{ gap: 8, marginBottom: 20 }} role="region" aria-label="Messages from us">
      {shown.map((b) => { const [cls, label] = STYLE[b.tone]; return (
        <div key={b.id} className={"notice " + cls} role={b.tone === "issue" ? "alert" : undefined}>
          <span style={{ flex: 1 }}><b>{label}:</b> {b.text}
            {b.link && <> {b.link.startsWith("/") ? <Link href={b.link}>Find out more</Link> : <a href={b.link} target="_blank" rel="noopener noreferrer">Find out more</a>}</>}</span>
          {b.tone !== "issue" && <button type="button" className="btn ghost sm" onClick={() => hide(b.id)} aria-label={`Hide this ${label.toLowerCase()}`}>Hide</button>}
        </div>); })}
    </div>
  );
}
