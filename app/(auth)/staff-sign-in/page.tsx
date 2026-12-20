/**
 * Page `/staff-sign-in`. Public (nobody is signed in yet). The sign-in for platform staff (super admin), kept apart
 * from the business sign-in so only staff email addresses are accepted there (STAFF_EMAIL_DOMAIN).
 * Permission checked on the server: none, public page (nobody is signed in yet).
 */
import type { Metadata } from "next";
import { StaffSignIn } from "./StaffSignIn";
export const metadata: Metadata = { title: "Staff sign-in" };
export default function Page() {
  return <StaffSignIn domain={process.env.STAFF_EMAIL_DOMAIN ?? "platform.example"} />;
}
