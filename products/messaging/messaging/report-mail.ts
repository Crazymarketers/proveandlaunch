/**
 * The one platform email SMS may send: "your scheduled report is ready", with a link (migration 0100). Kept in its
 * own file so the outreach guard (tests/mail/outreach-guard.test.ts) can allow exactly this and nothing else in
 * messaging to reach the platform mailer: platform email is never a channel for text a business wrote (S-293).
 */
import "server-only";
import { sendMail } from "@/shared/mail/mailer";
import type { TemplateData } from "@/shared/mail/templates";

/** Sends the report-ready email. `key` is stable per schedule and due time, so a retry never sends it twice. */
export function sendReportReady(to: string, tenantId: string, key: string, data: TemplateData["sms_report_ready"]): Promise<void> {
  return sendMail({ to, template: "sms_report_ready", tenantId, key, data });
}
