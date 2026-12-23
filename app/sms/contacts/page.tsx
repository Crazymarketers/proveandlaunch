/**
 * Page `/sms/contacts`. Permission checked on the server: `sms.send` (via smsPage; others see the permission-denied
 * state).
 *
 * The address book (BetaSMS spec, Phase 1): saved groups of numbers with their count on each network, the free number
 * tools (duplicate remover, valid-number test, network separator), and groups deleted in the last 30 days. Every
 * group is read through the business's own row-level security and the department rule, so a salesperson sees their
 * own groups, a lead their department's and the owner all of them.
 */

import type { Metadata } from "next";
import { listContactGroups, listDeletedContactGroups } from "@/products/messaging/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { SPACES } from "../departments";
import { ContactsView } from "./ContactsView";

export const metadata: Metadata = { title: "Address book" };

export default async function SmsContacts() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const [groups, deleted] = [await listContactGroups(g.actor), await listDeletedContactGroups(g.actor)];
  return <ContactsView groups={groups} deleted={deleted} space={SPACES[g.department].name} />;
}
