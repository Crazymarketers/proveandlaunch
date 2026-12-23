/**
 * Page `/reset/[token]`. Where a reset link lands. Built in the business sign-in style (not drawn separately on the canvas).
 * Permission checked on the server: none, public page (the reset token is the proof, checked on the server).
 */
import type { Metadata } from "next";
import Link from "next/link";
import { resetLinkState } from "@/platform/identity/password-reset";
import { AuthFrame } from "@/components/business/AuthFrame";
import { NewPassword } from "./NewPassword";

export const metadata: Metadata = { title: "Choose a new password", referrer: "no-referrer" };

export default async function Page({ params }: PageProps<"/reset/[token]">) {
  const { token } = await params;
  const st = await resetLinkState(token);
  if (!st) return (
    <AuthFrame title="Welcome back." lede="Pick up where your team left off.">
      <div className="box"><h2 className="h1">This link has expired</h2><p>Reset links work for 30 minutes and only once. Ask for a new one from the sign-in page.</p><Link className="btn lime wide" href="/sign-in">Return to sign in</Link></div>
    </AuthFrame>
  );
  return <NewPassword token={token} email={st.email} />;
}
