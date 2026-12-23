/**
 * The first-run consent screen, shared by /app/research/consent (owners) and /marketing/consent (marketing roles).
 * `actor` is null when the page's own server check found the person can't use research: the permission-denied state.
 */
import * as Disclaimer from "@/products/prove/disclaimer";
import type { Actor } from "@/platform/identity/permissions";
import { EmptyState } from "@/components/ui/States";
import { ButtonLink } from "@/components/ui/Button";
import { PageHeader } from "@/components/ui/Panel";
import { ConsentStep } from "./ConsentStep";

/** The consent screen, or the permission-denied state when `actor` is null. */
export async function ConsentScreen({ actor, next, self }: { actor: Actor | null; next: string; self: string }) {
  if (!actor) return <EmptyState eyebrow="Research" title="Research isn’t part of your role" line="Ask the owner if you need something from research." />;
  const r = await Disclaimer.consentStatus(actor);
  if (!r.ok) return <EmptyState title="This page didn’t load" line={r.error} action={<ButtonLink href={self}>Try again</ButtonLink>} />;
  const s = r.data;
  return (
    <div className="stack" style={{ gap: 24, maxWidth: 720 }}>
      <PageHeader eyebrow="Research" title="AI simulations" lede="Research results come from AI simulations of buyers. Please read this once before you run research." />
      {s.required ? (
        <>
          {s.acceptedVersion !== null && <p className="small" role="status">The disclaimer has changed since you last accepted it. Please read the new version.</p>}
          <ConsentStep version={s.version} checkbox={Disclaimer.DISCLAIMER.checkbox} full={Disclaimer.DISCLAIMER.full} next={next} />
        </>
      ) : (
        <EmptyState title="You’ve accepted the disclaimer"
          line={`You accepted version ${s.acceptedVersion} on ${s.acceptedAt!.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}.`}
          action={<ButtonLink variant="lime" href={next}>Continue</ButtonLink>} />
      )}
    </div>
  );
}
