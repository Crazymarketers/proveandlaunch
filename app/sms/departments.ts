/**
 * Each department's SMS space (owner, 20 Dec 2026: "every other department should have their own unique SMS sending
 * interface"). The space's name, what its overview says SMS is for there, and its first action differ per department;
 * what each person may see is decided on the server (migration 0091), never here. Mirrors messaging.department_of.
 */

import type { Role } from "@/platform/identity/permissions";

/** A department that sends SMS. The owner's space covers the whole business. */
export type SmsDepartment = "owner" | "marketing" | "sales" | "research" | "front_desk";

/** Which department a role sends from, or null for a role that doesn't send (the super admin). */
export function departmentOf(role: Role | string): SmsDepartment | null {
  if (role === "owner") return "owner";
  if (role === "marketing_lead" || role === "marketing_member") return "marketing";
  if (role === "co_admin_sales" || role === "sales_manager" || role === "sales") return "sales";
  if (role === "co_admin_research" || role === "research") return "research";
  if (role === "front_desk") return "front_desk";
  return null;
}

/** Roles that see their whole department's SMS in campaigns and reports (messaging.is_department_lead). */
export const isDepartmentLead = (role: string) => ["marketing_lead", "co_admin_sales", "sales_manager", "co_admin_research"].includes(role);

/** How each space names itself and what SMS is for there. */
export const SPACES: Record<SmsDepartment, { name: string; lede: string; sendHint: string }> = {
  owner: { name: "SMS", lede: "Send texts for the whole business, give your team SMS allowances, and see every department's delivery.",
    sendHint: "Texts you send come from the business balance." },
  marketing: { name: "Marketing SMS", lede: "Send campaigns to people who agreed to hear from you, and see what was delivered.",
    sendHint: "Promotions, launches and offers to people who opted in." },
  sales: { name: "Sales SMS", lede: "Text prospects and customers about follow-ups, quotes and meetings, and see what was delivered.",
    sendHint: "Follow-ups, quotes and meeting reminders." },
  research: { name: "Research SMS", lede: "Invite people to surveys and interviews by text, and see who it reached.",
    sendHint: "Survey links, interview invitations and thank-yous." },
  front_desk: { name: "Front desk SMS", lede: "Send appointment reminders and visitor notices, and see what was delivered.",
    sendHint: "Appointment reminders, confirmations and notices." },
};

/** A department's name in plain words, for reports and filters. */
export const DEPARTMENT_WORDS: Record<SmsDepartment, string> = { owner: "Owner", marketing: "Marketing", sales: "Sales", research: "Research", front_desk: "Front desk" };
