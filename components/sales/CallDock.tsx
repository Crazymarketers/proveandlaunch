"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/ui/Toast";
import { callStatus, hangUp, startCall } from "@/app/sales/actions";

/**
 * Click-to-call from the browser, the same on a lead and in the pipeline. The server checks the number and rings the
 * rep's browser phone; this answers that ring (microphone permission is asked once), plays the other side, follows the
 * call until it ends and offers Hang up. With no phone service switched on it plays a demo call through: nothing is dialled.
 */
type Live = { callId: string; demo: boolean; state: "starting" | "ringing" | "talking" | "ended"; startedAt: number | null; label: string };
type Rtc = { disconnect(): void; on(ev: string, fn: (n: { type?: string; call?: RtcCall }) => void): void; connect(): Promise<void> | void };
type RtcCall = { state: string; answer(p?: { remoteElement?: HTMLAudioElement }): Promise<void>; hangup(): Promise<void> };

/** The click-to-call dock's state and actions, shared by the lead page and the pipeline. */
export function useCallDock() {
  const toast = useToast();
  const router = useRouter();
  const [live, setLive] = useState<Live | null>(null);
  const [now, setNow] = useState(0);
  const audio = useRef<HTMLAudioElement>(null);
  const rtc = useRef<Rtc | null>(null);
  const rtcCall = useRef<RtcCall | null>(null);

  const stopRtc = useCallback(() => { try { rtc.current?.disconnect(); } catch { /* already gone */ } rtc.current = null; rtcCall.current = null; }, []);
  useEffect(() => stopRtc, [stopRtc]);

  // Follow the call: status every 2 seconds, a running timer every second.
  useEffect(() => {
    if (!live || live.state === "ended") return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    const p = setInterval(async () => {
      const r = await callStatus({ callId: live.callId }).catch(() => null);
      if (!r || !r.ok || !r.call) return;
      const c = r.call;
      if (c.status === "completed" || c.status === "failed") { setLive((l) => l && { ...l, state: "ended", label: c.status === "completed" ? "Call ended" : "Didn’t connect" }); stopRtc(); router.refresh(); }
      else if (c.status === "answered") setLive((l) => l && l.state !== "talking" ? { ...l, state: "talking", startedAt: Date.now(), label: "Talking" } : l);
      else if (c.status === "ringing") setLive((l) => l && { ...l, state: "ringing", label: "Ringing…" });
    }, 2000);
    return () => { clearInterval(t); clearInterval(p); };
  }, [live, router, stopRtc]);

  async function connectBrowserPhone(token: string) {
    const { TelnyxRTC } = await import("@telnyx/webrtc");
    const client = new TelnyxRTC({ login_token: token }) as unknown as Rtc;
    rtc.current = client;
    client.on("telnyx.notification", (n) => {
      // The server rings this browser for the call the rep just started: answer it straight away.
      if (n.type === "callUpdate" && n.call) {
        if (n.call.state === "ringing" && !rtcCall.current) { rtcCall.current = n.call; n.call.answer({ remoteElement: audio.current ?? undefined }).catch(() => toast("Your browser couldn’t answer the call. Allow the microphone and try again.")); }
        if (n.call.state === "hangup" || n.call.state === "destroy") rtcCall.current = null;
      }
    });
    client.on("telnyx.error", () => toast("Your browser phone lost its connection. The call will end."));
    await client.connect();
  }

  async function start(leadId: string) {
    if (live && live.state !== "ended") return;
    setLive({ callId: "", demo: false, state: "starting", startedAt: null, label: "Starting…" });
    let r;
    try { r = await startCall({ leadId }); } catch { r = { ok: false as const, error: "That didn’t go through. Nothing was dialled. Try again." }; }
    if (!r.ok) { setLive(null); toast(r.error); return; }
    const d = r.data as { callId: string; demo: boolean; login: { token: string } | null };
    setLive({ callId: d.callId, demo: d.demo, state: d.demo ? "talking" : "ringing", startedAt: d.demo ? Date.now() : null, label: d.demo ? "Demo call · talking" : "Ringing…" });
    toast(r.message);
    if (!d.demo && d.login) {
      try { await navigator.mediaDevices.getUserMedia({ audio: true }); await connectBrowserPhone(d.login.token); }
      catch { toast("Allow the microphone to talk. The call is ending."); await hangUp({ callId: d.callId }).catch(() => undefined); setLive(null); }
    }
  }

  async function end() {
    if (!live?.callId) return;
    try { await rtcCall.current?.hangup(); } catch { /* the server hangs up both legs too */ }
    const r = await hangUp({ callId: live.callId }).catch(() => ({ ok: false as const, error: "We couldn’t reach the server to hang up. Close the tab to end the call." }));
    if (!r.ok) { toast(r.error); return; }
    setLive((l) => l && { ...l, state: "ended", label: "Call ended" });
    stopRtc();
    router.refresh();
  }

  const secs = live?.startedAt ? Math.max(0, Math.floor((now - live.startedAt) / 1000)) : 0;
  const audioEl = <audio ref={audio} autoPlay aria-hidden="true" />;
  const dock = live && (
    <div className="card" role="region" aria-label="Call in progress" style={{ position: "sticky", bottom: 12, zIndex: 20, flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
      <span className={live.state === "talking" ? "tag lime" : live.state === "ended" ? "tag" : "tag ink"}>{live.label}</span>
      {live.startedAt && <b className="num" aria-label="Call length">{Math.floor(secs / 60)}:{String(secs % 60).padStart(2, "0")}</b>}
      <p className="sr-only" role="status" aria-live="polite">{live.label}</p>
      <span style={{ flex: 1 }} />
      {live.state !== "ended"
        ? <button type="button" className="btn sm" onClick={end} disabled={live.state === "starting"}>Hang up</button>
        : <button type="button" className="btn ghost sm" onClick={() => setLive(null)}>Close</button>}
      {audioEl}
    </div>
  );
  // Screens with their own call display (the Sales Floor dialer) render `audioEl` and use `secs` instead of `dock`.
  return { start, end, dock, busy: !!live && live.state !== "ended", live, secs, audioEl: live ? audioEl : null, close: () => setLive(null) };
}
