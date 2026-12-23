/**
 * Next.js proxy (runs before every request): a cheap first gate that sends people without a session cookie to the
 * right sign-in page and sets the nonce-based Content-Security-Policy. It never decides access: every page and action
 * still checks the session and permission on the server.
 */

import { NextResponse, type NextRequest } from "next/server";

const COOKIE = "__Host-mf_session";
const PUBLIC = [/^\/staff-sign-in/, /^\/setup$/, /^\/sign-in/, /^\/sales-sign-in$/, /^\/sign-up/, /^\/opt-out$/, /^\/terms$/, /^\/developers\/sms-api$/, /^\/invite\//, /^\/reset\//, /^\/api\/stripe\/webhook$/, /^\/api\/stripe\/connect$/, /^\/api\/jobs\/run$/, /^\/api\/ops\/(feed|report)$/, /^\/api\/voice\/network-config$/, /^\/api\/webhooks\/[A-Za-z0-9_-]{1,60}(\/[A-Za-z0-9_-]{1,100})?$/, /^\/api\/calendar\/notify\/[A-Za-z0-9_-]{1,60}\/[A-Za-z0-9_-]{20,100}$/, /^\/_next\//, /^\/favicon/, /^\/api\/health$/,
  // The installable app's manifest and icons (phase 4b): browsers fetch them without the session cookie.
  /^\/manifest\.webmanifest$/, /^\/icons\/[a-z0-9-]+\.png$/,
  // A newsletter's open pixel, tracked links, one-click unsubscribe and unsubscribe page (phase 5b): read in mail apps.
  /^\/api\/nl\/(o|u)\/[A-Za-z0-9_-]{43}$/, /^\/api\/nl\/c\/[A-Za-z0-9_-]{43}\/[0-9]{1,2}$/, /^\/unsubscribe\/[A-Za-z0-9_-]{43}$/,
  // Partners calling us with no session: wallet top-up webhooks (phase 2, S-331: they were sent to sign-in) and every
  // step of a USSD dial (phase 5d). Each route checks the partner's signature or key itself.
  /^\/api\/payments\/(paystack|flutterwave)$/, /^\/api\/ussd\/[A-Za-z0-9_-]{1,60}$/,
  // Our own test handsets' forwarding app (IND-024 G9): it proves itself with the handset's key, checked in the route.
  /^\/api\/sms\/handsets$/];

/**
 * Fast first pass only: sends people with no session cookie to sign-in and sets security headers.
 * The real check (session + permission) runs on the server in requireActor() for every page and action.
 */
export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const isPublic = PUBLIC.some((r) => r.test(pathname));
  // Content Security Policy with a fresh nonce per request. Next.js reads it from the request
  // headers and puts the nonce on its own scripts, so injected inline scripts can't run.
  const dev = process.env.NODE_ENV !== "production";
  const nonce = btoa(crypto.randomUUID());
  // The sales app's browser phone talks to the voice provider's signalling server and uses the microphone; nowhere else does.
  const phone = pathname.startsWith("/sales");
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'", // React style attributes
    "img-src 'self' data: blob:", "font-src 'self'", `connect-src 'self'${phone ? " wss://rtc.telnyx.com" : ""}${dev ? " ws:" : ""}`,
    "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
    ...(dev ? [] : ["upgrade-insecure-requests"]),
  ].join("; ");
  const reqHeaders = new Headers(req.headers);
  reqHeaders.set("x-nonce", nonce);
  // The path the server checks products against (platform/identity/entitlements.ts). Always overwritten here, so a
  // browser can't send its own.
  reqHeaders.set("x-path", pathname);
  reqHeaders.set("Content-Security-Policy", csp);
  let res: NextResponse;
  if (!isPublic && !req.cookies.has(COOKIE)) {
    const to = req.nextUrl.clone();
    to.pathname = pathname.startsWith("/console") ? "/staff-sign-in" : pathname === "/sales" || pathname.startsWith("/sales/") ? "/sales-sign-in" : "/sign-in";
    to.search = "";
    res = NextResponse.redirect(to);
  } else {
    res = NextResponse.next({ request: { headers: reqHeaders } });
  }
  const h = res.headers;
  h.set("Content-Security-Policy", csp);
  h.set("X-Content-Type-Options", "nosniff");
  h.set("X-Frame-Options", "DENY");
  h.set("Referrer-Policy", "strict-origin-when-cross-origin");
  // The microphone: the browser phone on the sales pages, and spoken answers in the research brief.
  const mic = phone || pathname.startsWith("/marketing/research/");
  h.set("Permissions-Policy", `camera=(), microphone=${mic ? "(self)" : "()"}, geolocation=()`);
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  if (process.env.NODE_ENV === "production") h.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
  return res;
}

/** Run the proxy on every route except static assets. */
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
