"use client";
/**
 * "Turn off two-step sign-in" for the signed-in person's own account, used on every role's settings screen. A button opens
 * the design's modal, which asks for the current password and a code from the authenticator app (or a recovery code).
 * Nothing is decided here: the server checks both, throttles wrong tries and audits the change. The fields are cleared on
 * every answer and never kept after the dialog closes.
 *
 * `required` comes from the server: the person's role (super admin, owner) or their business makes two-step mandatory, so
 * it comes back at their next sign-in. The dialog says so up front instead of letting them think it's gone for good.
 */

import { useState } from "react";
import { Modal } from "@/components/sales/Modal";
import { useRun } from "@/components/console/useRun";
import { PasswordInput } from "./PasswordInput";
import { turnOffMyTwoStep } from "@/app/account/actions";
import type { TwoStepView } from "./two-step-label";

const WHY: Record<"role" | "business", string> = {
  role: "Your role needs two-step sign-in, so you’ll set it up again with a fresh QR code the next time you sign in. Use this if you lost or replaced your phone.",
  business: "Your business needs two-step sign-in, so you’ll set it up again with a fresh QR code the next time you sign in. Use this if you lost or replaced your phone.",
};

/** The button and its dialog. Renders nothing when two-step is already off. */
export function TwoStepOff({ status, disabled = false }: { status: TwoStepView; disabled?: boolean }) {
  const { run, pending } = useRun();
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ password: "", code: "" });
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);
  if (!status.on) return null;
  const close = () => { setOpen(false); setF({ password: "", code: "" }); setErr(null); };

  async function submit() {
    let failed: { field?: string; error: string } | null = null;
    await run(turnOffMyTwoStep({ password: f.password, code: f.code }), { onOk: close, onFail: (r) => { failed = r; } });
    if (failed) {
      const fl = failed as { field?: string; error: string };
      setF({ password: fl.field === "password" ? "" : f.password, code: "" });
      setErr({ field: fl.field, msg: fl.error });
    }
  }

  return (
    <>
      <button type="button" className="btn sm" disabled={disabled || pending} onClick={() => setOpen(true)}>Turn off two-step sign-in</button>
      <Modal open={open} onClose={close} eyebrow="Security" title="Turn off two-step sign-in?" width={480}
        actions={<>
          <button type="button" className="btn ghost" onClick={close}>Cancel</button>
          <button type="submit" form="tso-form" className="btn danger" disabled={pending || !f.password || !f.code}>{pending ? "Turning off…" : "Turn off two-step sign-in"}</button>
        </>}>
        <form id="tso-form" className="stack s8" noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <p className="small" style={{ margin: 0 }}>{status.why ? WHY[status.why] : "Signing in will need only your password. Your other devices are signed out, and we email you that it changed."}</p>
          {status.why && <p className="small muted" style={{ margin: 0 }}>Your other devices are signed out, and we email you that it changed.</p>}
          <div className="field"><label htmlFor="tso-pw">Current password</label>
            <PasswordInput id="tso-pw" value={f.password} maxLength={256} autoComplete="current-password" onChange={(e) => { setF({ ...f, password: e.target.value }); setErr(null); }}
              aria-invalid={err?.field === "password"} aria-describedby={err?.field === "password" ? "tso-e" : undefined} /></div>
          <div className="field"><label htmlFor="tso-code">Code from your authenticator app</label>
            <input id="tso-code" className="input num" value={f.code} maxLength={20} autoComplete="one-time-code" spellCheck={false} autoCapitalize="none"
              onChange={(e) => { setF({ ...f, code: e.target.value }); setErr(null); }}
              aria-invalid={err?.field === "code"} aria-describedby={err?.field === "code" ? "tso-e tso-h" : "tso-h"} />
            <span className="tiny muted" id="tso-h">The 6-digit code it shows now. Lost your phone? Use one of your recovery codes instead.</span></div>
          {err && <p className="ferr" id="tso-e" role="alert">{err.msg}</p>}
        </form>
      </Modal>
    </>
  );
}
