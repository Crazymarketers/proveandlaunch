/**
 * Platform email templates. A closed set: account access, security notices and billing receipts only. There is no
 * free-text template, so platform email can't be used to write to prospects (sales email goes through the business's
 * own sequencer). Each template returns a subject, a plain-text body and an HTML body in the design (docs/design-handoff.md):
 * off-white page, white panel, ink header with the wordmark and a lime rule, Anton headline, Inter body, JetBrains Mono
 * for codes and eyebrows, one lime button. Copy is short and plain. Every value is escaped; links must be https
 * (or http on localhost, for development).
 */

const C = { bg: "#F8F7F4", ink: "#111111", lime: "#D5F500", surface: "#FFFFFF", muted: "#5C5D55", line: "#E4E2DB", alert: "#B93A0B" } as const;
const DISPLAY = "Anton, Impact, 'Arial Narrow Bold', sans-serif";
const BODY = "Inter, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif";
const MONO = "'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace";

/** A rendered email: subject plus plain-text and HTML bodies. */
export type Rendered = { subject: string; text: string; html: string };

/** Every platform email template and the values it needs. All values are escaped before they reach HTML. */
export type TemplateData = {
  signup_code: { code: string; minutes: number };
  /** Sent instead of a sign-up code when the address already has an account, so sign-up never reveals who has one. */
  account_exists: { signInUrl: string; resetUrl: string };
  invite: { inviter: string; business: string; url: string; days: number };
  password_reset: { url: string; minutes: number; why: "forgot" | "access_reset" };
  password_changed: { url: string };
  /** Two-step sign-in was turned off from the person's own settings. `stillRequired`: their role or business makes them set it up again. */
  two_step_off: { url: string; stillRequired: boolean };
  security_alert: { severity: string; kind: "alert" | "incident"; title: string; business: string | null; url: string };
  billing_receipt: { business: string; amountCents: number; currency: string; number: string | null; paidAt: Date; url: string | null };
  /** A scheduled SMS report is ready. Carries a link only, never figures, numbers or texts, so nothing sits in a mailbox. */
  sms_report_ready: { business: string; every: "day" | "week" | "month"; format: "xlsx" | "csv" | "pdf"; url: string };
};
/** The name of a platform email template. */
export type TemplateKey = keyof TemplateData;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
/** One line, no control characters: for subjects and names. */
const line = (s: string, max = 200) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function link(u: string): string {
  let url: URL;
  try { url = new URL(u); } catch { throw new Error("An email link must be a full address"); }
  const local = url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url.protocol !== "https:" && !local) throw new Error("An email link must use https");
  return url.toString();
}

function money(cents: number, currency: string): string {
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(cents / 100); }
  catch { return `${(cents / 100).toFixed(2)} ${line(currency, 3).toUpperCase()}`; }
}

type Block = { eyebrow: string; headline: string; paras: string[]; code?: string; button?: { label: string; url: string }; rows?: [string, string][]; note: string };

/** The one layout every platform email uses. Tables and inline styles, so it holds in every mail app. */
function layout(b: Block): string {
  const p = (t: string) => `<p style="margin:0 0 14px;font:400 15px/1.55 ${BODY};color:${C.ink};">${esc(t)}</p>`;
  const code = b.code ? `<p style="margin:4px 0 18px;font:600 32px/1.2 ${MONO};letter-spacing:6px;color:${C.ink};">${esc(b.code)}</p>` : "";
  const button = b.button ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 18px;"><tr><td style="background:${C.lime};border-radius:6px;">
      <a href="${esc(b.button.url)}" style="display:inline-block;padding:12px 20px;font:600 14px/1 ${BODY};color:${C.ink};text-decoration:none;">${esc(b.button.label)}</a></td></tr></table>` : "";
  const rows = b.rows?.length ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:4px 0 18px;border-top:1px solid ${C.line};">${b.rows.map(([k, v]) =>
    `<tr><td style="padding:10px 0;border-bottom:1px solid ${C.line};font:400 13px/1.4 ${MONO};color:${C.muted};text-transform:uppercase;letter-spacing:.5px;">${esc(k)}</td>
      <td align="right" style="padding:10px 0;border-bottom:1px solid ${C.line};font:600 14px/1.4 ${BODY};color:${C.ink};">${esc(v)}</td></tr>`).join("")}</table>` : "";
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light">
<title>${esc(b.headline)}</title></head>
<body style="margin:0;padding:0;background:${C.bg};">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${C.bg};"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:560px;background:${C.surface};border:1px solid ${C.line};border-radius:8px;overflow:hidden;">
<tr><td style="background:${C.ink};border-bottom:3px solid ${C.lime};padding:18px 28px;font:400 20px/1 ${DISPLAY};letter-spacing:1px;color:#FFFFFF;">PROVEANDLAUNCH<span style="color:${C.lime};">&reg;</span></td></tr>
<tr><td style="padding:28px 28px 12px;">
<p style="margin:0 0 8px;font:500 11px/1.4 ${MONO};letter-spacing:1.5px;text-transform:uppercase;color:${C.muted};">${esc(b.eyebrow)}</p>
<h1 style="margin:0 0 16px;font:400 28px/1.1 ${DISPLAY};text-transform:uppercase;color:${C.ink};">${esc(b.headline)}</h1>
${b.paras.map(p).join("")}${code}${button}${rows}
<p style="margin:0 0 16px;font:400 13px/1.5 ${BODY};color:${C.muted};">${esc(b.note)}</p>
</td></tr>
<tr><td style="padding:16px 28px;border-top:1px solid ${C.line};font:400 12px/1.5 ${BODY};color:${C.muted};">Prove and Launch &middot; Account email. You can&#39;t unsubscribe from these because they keep your account safe.</td></tr>
</table></td></tr></table></body></html>`;
}

function text(b: Block): string {
  return [b.headline, "", ...b.paras, ...(b.code ? [b.code, ""] : []), ...(b.button ? [`${b.button.label}: ${b.button.url}`, ""] : []),
    ...(b.rows ?? []).map(([k, v]) => `${k}: ${v}`), ...(b.rows?.length ? [""] : []), b.note, "", "Prove and Launch"].join("\n").replace(/\n{3,}/g, "\n\n");
}

function build(subject: string, b: Block): Rendered {
  return { subject: line(subject), text: text(b), html: layout(b) };
}

/** The renderers, one per template. They escape every value and strip control characters from single lines. */
export const TEMPLATES: { [K in TemplateKey]: (d: TemplateData[K]) => Rendered } = {
  signup_code: (d) => {
    const code = line(d.code, 12);
    return build(`${code} is your Prove and Launch code`, {
      eyebrow: "Sign-up code", headline: "Your code", paras: [`Enter this code to finish creating your account. It works for ${d.minutes} minutes.`], code,
      note: "If you didn’t try to create a Prove and Launch account, ignore this email.",
    });
  },
  account_exists: (d) => build("You already have a Prove and Launch account", {
    eyebrow: "Sign-up", headline: "You already have an account",
    paras: ["Someone tried to create a Prove and Launch account with this email, but it already has one. Sign in instead, or reset your password if you’ve forgotten it."],
    button: { label: "Sign in", url: link(d.signInUrl) },
    note: `Forgot your password? Reset it at ${link(d.resetUrl)}. If this wasn’t you, ignore this email; nothing has changed.`,
  }),
  invite: (d) => {
    const inviter = line(d.inviter, 80), business = line(d.business, 120);
    return build(`${inviter} invited you to ${business} on Prove and Launch`, {
      eyebrow: "Invitation", headline: `Join ${business}`, paras: [`${inviter} invited you to join ${business} on Prove and Launch.`],
      button: { label: "Accept invitation", url: link(d.url) }, note: `The link works for ${d.days} days. If you weren’t expecting this, ignore this email.`,
    });
  },
  password_reset: (d) => {
    const forgot = d.why === "forgot";
    return build(forgot ? "Reset your Prove and Launch password" : "Your Prove and Launch access was reset", {
      eyebrow: forgot ? "Password reset" : "Access reset", headline: forgot ? "Reset your password" : "Choose a new password",
      paras: [forgot ? "Someone asked to reset the password for this account." : "Your business owner reset your access, so you were signed out everywhere."],
      button: { label: "Choose new password", url: link(d.url) },
      note: `The link works for ${d.minutes} minutes and only once.${forgot ? " If it wasn’t you, ignore this email; your password stays the same." : ""}`,
    });
  },
  password_changed: (d) => build("Your Prove and Launch password was changed", {
    eyebrow: "Security", headline: "Password changed", paras: ["The password for this account was just changed, and every other session was signed out."],
    button: { label: "Sign in", url: link(d.url) }, note: "If this wasn’t you, reset your password now and tell your business owner.",
  }),
  two_step_off: (d) => build("Two-step sign-in was turned off on your ProveAndLaunch account", {
    eyebrow: "Security", headline: "Two-step sign-in turned off",
    paras: ["Two-step sign-in was just turned off for this account, and every other session was signed out.",
      d.stillRequired ? "Your account still needs it, so you’ll set it up again with your authenticator app the next time you sign in." : "From now on, signing in needs only your password. You can turn two-step sign-in back on from your settings."],
    button: { label: "Sign in", url: link(d.url) }, note: "If this wasn’t you, reset your password now and tell your business owner or platform support.",
  }),
  security_alert: (d) => {
    const title = line(d.title, 200), sev = cap(line(d.severity, 20));
    return build(`[Prove and Launch] ${sev} ${d.kind}: ${title}`, {
      eyebrow: `${sev} ${d.kind}`, headline: d.kind === "incident" ? "New incident" : "Security alert", paras: [title, ...(d.business ? [`Business: ${line(d.business, 120)}`] : [])],
      button: { label: "Open in console", url: link(d.url) }, note: "Details stay in the console.",
    });
  },
  billing_receipt: (d) => {
    const amount = money(d.amountCents, d.currency), business = line(d.business, 120);
    const date = d.paidAt.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
    return build(`Receipt for ${amount} · Prove and Launch`, {
      eyebrow: "Receipt", headline: "Payment received", paras: [`Thanks. We received ${amount} for ${business}.`],
      rows: [["Amount", amount], ["Date", date], ...(d.number ? [["Invoice", line(d.number, 60)] as [string, string]] : [])],
      ...(d.url ? { button: { label: "View invoice", url: link(d.url) } } : {}),
      note: "Invoices are also in Billing in Prove and Launch.",
    });
  },
  sms_report_ready: (d) => {
    const business = line(d.business, 120);
    const period = d.every === "day" ? "daily" : d.every === "week" ? "weekly" : "monthly";
    const kind = d.format === "xlsx" ? "Excel" : d.format === "pdf" ? "PDF" : "CSV";
    return build(`Your ${period} SMS report for ${business} is ready`, {
      eyebrow: "SMS report", headline: "Your report is ready",
      paras: [`Your ${period} SMS report for ${business} is ready to download as ${kind}.`, "Sign in to download it. The figures stay in Prove and Launch, not in this email."],
      button: { label: "Download report", url: link(d.url) },
      note: "You asked for this report on the Reports page in SMS. Stop it there at any time.",
    });
  },
};

/** Whether a string names a known template (guards against prototype keys). */
export function isTemplate(k: string): k is TemplateKey { return Object.prototype.hasOwnProperty.call(TEMPLATES, k); }

/** Renders a template with its values. Throws for an unknown template. */
export function render<K extends TemplateKey>(key: K, data: TemplateData[K]): Rendered {
  if (!isTemplate(key)) throw new Error("Unknown email template");
  return TEMPLATES[key](data);
}
