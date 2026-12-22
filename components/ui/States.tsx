/**
 * The design's page states: empty, loading and permission denied (the error state lives in ./ErrorState.tsx).
 */

import type { ReactNode } from "react";
import { ButtonLink } from "./Button";
import Link from "next/link";

/** Design `.panel.empty`: a title, one line, and an optional action. */
export function EmptyState({ title, line, action, eyebrow }: { title: string; line: ReactNode; action?: ReactNode; eyebrow?: string }) {
  return (
    <section className="panel empty">
      {eyebrow && <span className="eyebrow">{eyebrow}</span>}
      <h2 className="h2">{title}</h2>
      <span className="small" style={{ maxWidth: 440 }}>{line}</span>
      {action}
    </section>
  );
}

/** Design skeleton: KPI blocks and table rows. Shown by loading.tsx (Next waits ~100ms before showing it). */
export function LoadingState({ kpis = 4, rows = 4 }: { kpis?: number; rows?: number }) {
  const bar = (w: string, h: number) => <span className="sk" style={{ width: w, height: h }} />;
  return (
    <div className="stack" style={{ gap: 24 }} role="status" aria-busy="true" aria-label="Loading">
      {kpis > 0 && (
        <div className="kpis k4">
          {Array.from({ length: kpis }, (_, i) => <div className="kpi" key={i}>{bar("60%", 14)}{bar("45%", 28)}{bar("70%", 14)}</div>)}
        </div>
      )}
      <div className="tbl-wrap">
        {Array.from({ length: rows }, (_, i) => (
          <div className="skr" key={i}>{bar("22%", 16)}{bar("16%", 16)}{bar("12%", 16)}{bar("18%", 16)}{bar("10%", 16)}</div>
        ))}
      </div>
    </div>
  );
}

/** Design copy: "Platform staff only / This console is for platform staff." */
export function PermissionDenied({ signedInAs = "a business user" }: { signedInAs?: string }) {
  return (
    <div className="panel empty" style={{ margin: "40px auto", maxWidth: 560 }}>
      <span className="eyebrow">Platform staff only</span>
      <h1 className="h1">This console is for platform staff.</h1>
      <p className="small">You’re signed in as {signedInAs}. Business accounts can’t open it.</p>
      <ButtonLink variant="lime" href="/staff-sign-in">Go to staff sign-in</ButtonLink>
      {/* Business users reach this from an old link; give them a way back instead of a dead end. */}
      <Link className="small" href="/">Back to your workspace</Link>
    </div>
  );
}
