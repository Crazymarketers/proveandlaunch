/**
 * Page `/invite/[token]`. Where an invitation link lands. Built in the business sign-in style (not drawn separately on the canvas).
 * Permission checked on the server: none, public page (the invitation token is the proof, checked on the server).
 */
import type { Metadata } from "next";
import Link from "next/link";
import { lookupInvitation } from "@/platform/identity/invitations";
import { AuthFrame } from "@/components/business/AuthFrame";
import { Join } from "./Join";

export const metadata: Metadata = { title: "Join your team", referrer: "no-referrer" };

const ENDED: Record<string, [string, string]> = {
  accepted: ["You’ve already joined", "Sign in with the email and password you chose."],
  revoked: ["This invite was withdrawn", "Ask the person who invited you to send a new one."],
  expired: ["This invite has expired", "Invites work for 7 days. Ask the person who invited you to send it again."],
  closed: ["This business can’t take new people right now", "Ask the person who invited you."],
};

export default async function Page({ params }: PageProps<"/invite/[token]">) {
  const { token } = await params;
  const inv = await lookupInvitation(token);
  if (!inv || inv.state !== "open") {
    const [h, p] = inv ? ENDED[inv.state] : ["This link doesn’t work", "Check you used the whole link from the email, or ask for a new invite."];
    return (
      <AuthFrame title="Join your team." lede="Find buyers. Sell more.">
        <div className="box"><h2 className="h1">{h}</h2><p>{p}</p><Link className="btn lime wide" href="/sign-in">Sign in</Link></div>
      </AuthFrame>
    );
  }
  return <Join token={token} business={inv.business} email={inv.email} name={inv.name} owner={inv.role === "owner"} />;
}
