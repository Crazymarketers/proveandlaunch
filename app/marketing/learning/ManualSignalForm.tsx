"use client";
/**
 * Manual post-launch signal form (client): record what happened (price accepted or best market) for an experiment.
 */

import { useState, useTransition } from "react";
import { Field } from "@/components/ui/Field";
import { logManualSignal } from "./actions";

type Errors = Partial<Record<"dimension" | "actual" | "observation" | "metric" | "value" | "observedAt" | "form", string>>;
const FIELDS = ["dimension", "actual", "observation", "metric", "value", "observedAt"] as const;
const today = () => new Date().toISOString().slice(0, 10);

/** Post-launch result for a Reaction or Market experiment. Validated again on the server. */
export function ManualSignalForm({ experimentId }: { experimentId: string }) {
  const [v, setV] = useState({ dimension: "price_accepted", actual: "", observation: "", metric: "", value: "", observedAt: today() });
  const [errors, setErrors] = useState<Errors>({});
  const [done, setDone] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => { setV({ ...v, [k]: e.target.value }); setErrors({ ...errors, [k]: undefined, form: undefined }); setDone(null); };

  // Checked on leaving a field; the server checks everything again.
  const blur = (k: keyof typeof v) => () => {
    const msg = k === "actual" && !v.actual.trim() ? "Say what actually happened, for example “$79 a month” or “Texas”."
      : k === "observation" && v.observation.trim().length > 0 && v.observation.trim().length < 10 ? "Add a little more detail (at least 10 characters)."
      : k === "value" && v.value.trim() && Number.isNaN(Number(v.value)) ? "Use a number, for example 42 or 3.5." : undefined;
    if (msg) setErrors((e) => ({ ...e, [k]: msg }));
  };

  function submit(e: React.FormEvent) {
    e.preventDefault();
    start(async () => {
      const r = await logManualSignal({ experimentId, ...v });
      if (r.ok) { setDone(r.message); setV({ ...v, actual: "", observation: "", metric: "", value: "" }); return; }
      const f = FIELDS.includes(r.field as never) ? (r.field as keyof Errors) : "form";
      setErrors({ [f]: r.error });
    });
  }

  return (
    <form className="stack" onSubmit={submit} noValidate aria-describedby={errors.form ? "ms-form-e" : undefined}>
      <div className="g2">
        <Field label="What did you observe?" error={errors.dimension}>
          {(p) => (
            <select className="select" {...p} value={v.dimension} onChange={set("dimension")}>
              <option value="price_accepted">The price buyers accepted</option>
              <option value="best_market">The market that took it up best</option>
            </select>
          )}
        </Field>
        <Field label="What actually happened" help={v.dimension === "price_accepted" ? "For example: $79 a month" : "For example: Dental clinics 11–50 staff in Texas"} error={errors.actual}>
          {(p) => <input className={"input" + (errors.actual ? " err" : "")} {...p} value={v.actual} maxLength={120} onChange={set("actual")} onBlur={blur("actual")} />}
        </Field>
      </div>
      <Field label="Your observation" help="What you saw after launch and where it came from. Don’t include customers’ names or contact details." error={errors.observation}>
        {(p) => <textarea className="textarea" {...p} value={v.observation} maxLength={1000} onChange={set("observation")} onBlur={blur("observation")} />}
      </Field>
      <div className="g2">
        <Field label="Measure (optional)" help="For example: sign-ups, conversion rate" error={errors.metric}>
          {(p) => <input className="input" {...p} value={v.metric} maxLength={60} onChange={set("metric")} />}
        </Field>
        <Field label="Number (optional)" error={errors.value}>
          {(p) => <input className={"input" + (errors.value ? " err" : "")} {...p} inputMode="decimal" value={v.value} onChange={set("value")} onBlur={blur("value")} />}
        </Field>
      </div>
      <Field label="Date observed" error={errors.observedAt}>
        {(p) => <input className="input" type="date" {...p} value={v.observedAt} max={today()} onChange={set("observedAt")} style={{ maxWidth: 220 }} />}
      </Field>
      {errors.form && <p className="err-t" id="ms-form-e" role="alert">{errors.form}</p>}
      {done && <p className="small" role="status">{done}</p>}
      <div><button type="submit" className="btn" disabled={pending} aria-busy={pending}>{pending ? "Saving…" : "Save result"}</button></div>
    </form>
  );
}
