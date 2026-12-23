/**
 * Page `/sales/leads/[id]`. Design: Lead-z369. Contact, why now, next step, history, and logging calls with outcome tags.
 * Permission checked on the server: `sales.workspace` (salesPage); the sales module keeps salespeople to their own leads.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import * as S from "@/products/launch/sales";
import * as AI from "@/platform/ai";
import { due, whenWithTime } from "@/shared/format";
import { data, salesPage, seesTeam } from "../../page-guard";
import { LeadView } from "./LeadView";
import type { AssistantData } from "./AssistantPanel";
import type { CalendarView, MeetingView } from "./MeetingPanel";
import type { SequenceData } from "./SequencePanel";
import type { CallData, CallSummaryView } from "./CallPanel";
import type { EmailData } from "./EmailPanel";
import type { InvoiceData } from "./InvoicePanel";

export const metadata: Metadata = { title: "Lead" };

export default async function Lead({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const actor = (await salesPage())!;
  const { id } = await params;
  const d = data(await S.leadDetail(actor, id));
  if (!d) notFound();
  const team = actor.role === "owner" ? data(await S.sellers(actor)) : [];
  const l = d.lead;
  const ai = data(await AI.assistantFor(actor, id));
  const base = (x: AI.Suggestion) => ({ id: x.id, status: x.status, sources: x.sources, flags: x.flags, when: whenWithTime(x.createdAt) });
  const assistant: AssistantData = ai && {
    engine: ai.engine,
    brief: ai.brief && { ...(ai.brief.content as AI.Brief), ...base(ai.brief) },
    followUp: ai.followUp && { ...(ai.followUp.content as AI.FollowUp), ...((ai.followUp.content as { approved?: { subject: string; body: string } }).approved ?? {}), ...base(ai.followUp) },
    summary: ai.summary && { ...(ai.summary.content as AI.Summary), ...base(ai.summary) },
  };
  const calendar = data(await S.myCalendar(actor)) as CalendarView;
  const sp = await searchParams;
  const connectError = typeof sp.connect_error === "string" ? sp.connect_error.slice(0, 20) : null;
  const now = new Date();
  const meetings: MeetingView[] = d.meetings.map((m) => ({ id: m.id, title: m.title, when: S.meetingTime(m.startsAt, m.timeZone), startsAt: m.startsAt.toISOString(),
    durationMin: Math.round((+m.endsAt - +m.startsAt) / 60_000), joinUrl: m.joinUrl, status: m.status, response: S.RESPONSE_LABEL[m.response], mine: m.ownerId === actor.userId, demo: m.demo, upcoming: m.status === "scheduled" && m.endsAt > now }));
  const blocked = d.optedOut ? `${l.name} asked not to be contacted, so meetings can’t be booked.`
    : !l.email ? `Reveal ${l.name}’s email first, so the invitation has somewhere to go.`
    : l.stage === "won" || l.stage === "lost" ? "This lead is closed. Move it back to an open stage to book a meeting." : null;
  const epr = d.optedOut ? null : await S.emailPanel(actor, id).catch(() => null); // a mailbox failure shows in its panel, not over the whole page
  const ep = epr?.ok ? epr.data : null;
  const mb = ep?.mailbox;
  const email: EmailData = ep && mb ? { blocked: ep.blocked, dailyLimit: ep.dailyLimit, needsFooter: ep.needsFooter, thread: ep.thread,
    mailbox: mb.state === "demo" ? { state: "demo" } : mb.state === "not_connected" ? { state: "not_connected", hasChoices: mb.choices.length > 0 }
      : { state: mb.state, label: mb.label, address: mb.address } } : null;
  const sqr = await S.sequencePanel(actor, id).catch(() => null); // a sequence failure shows in its panel, not over the whole page
  const sq = sqr?.ok ? sqr.data : null;
  const sequences: SequenceData = sq && { mode: sq.status.mode, needsReconnect: sq.status.needsReconnect, liveUpdates: sq.status.liveUpdates, unreachable: sq.unreachable,
    blocked: sq.blocked, sequences: sq.sequences, rules: sq.rules,
    enrolments: sq.enrolments.map((e) => ({ sequenceId: e.sequenceId, sequenceName: e.sequenceName, status: e.status, label: e.label, started: whenWithTime(new Date(e.startedAt)) })) };
  const cpr = await S.callPanel(actor, id).catch(() => null); // a phone failure shows in its panel, not over the whole page
  const cp = cpr?.ok ? cpr.data : null;
  const calls: CallData = cp && { via: cp.via, canCall: cp.canCall, canText: cp.canText, blocked: cp.blocked, textBlocked: cp.textBlocked, phoneMasked: cp.phoneMasked,
    recordCalls: cp.recordCalls, consentMessage: cp.consentMessage, optOutLine: cp.optOutLine,
    calls: cp.calls.map((c) => ({ id: c.id, when: whenWithTime(new Date(c.startedAt)), label: c.label, length: c.length, recorded: c.recorded, consent: c.consent,
      recording: c.recording, transcript: c.transcript, mine: seesTeam(actor) || c.userId === actor.userId })),
    texts: cp.texts.map((t) => ({ id: t.id, direction: t.direction, body: t.body, status: t.status, when: whenWithTime(new Date(t.at)) })) };
  const cs = ai?.callSummary;
  const callSummary: CallSummaryView = cs ? { id: cs.id, status: cs.status as NonNullable<CallSummaryView>["status"], when: whenWithTime(cs.createdAt),
    points: (cs.content as AI.Summary).points ?? [], outcome: (cs.content as AI.Summary).outcome ?? null, nextStep: (cs.content as AI.Summary).nextStep ?? "" } : null;
  const ivr = await S.invoicePanel(actor, id).catch(() => null); // an invoice failure shows in its panel
  const iv = ivr?.ok ? ivr.data : null;
  const invoices: InvoiceData = iv && { state: iv.state, products: iv.products, blocked: iv.blocked, email: iv.email,
    invoices: iv.invoices.map((i) => ({ id: i.id, number: i.number, amount: i.amount, status: i.status, statusLabel: i.statusLabel, payUrl: i.payUrl, pdfUrl: i.pdfUrl,
      sent: i.paidAt ? `paid ${whenWithTime(i.paidAt).toLowerCase()}` : `sent ${whenWithTime(i.sentAt).toLowerCase()}`, canVoid: i.canVoid, lines: i.lines, problem: i.problem })) };
  const pb = await S.playbookPanel(actor, { leadId: id }).catch(() => null); // a playbook failure shows in its panel
  const playbooks = pb?.ok ? pb.data : null;
  const insight = ai?.brief ? (ai.brief.content as AI.Brief).research[0]?.text ?? "" : "";
  return (
    <LeadView
      lead={{ id: l.id, name: l.name, title: l.title, company: l.company, city: l.city, email: l.email, phone: l.phone, dnc: l.phoneDnc, stage: l.stage, valueCents: l.valueCents,
        nextStep: l.nextStep, nextAt: l.nextAt ? due(l.nextAt) : "", overdue: !!l.nextAt && l.nextAt < new Date(), owner: d.ownerName, ownerId: l.ownerId,
        lastOutcome: l.lastOutcome ? S.OUTCOME_LABEL[l.lastOutcome] : "", size: d.company ? (d.company.staff ? `${d.company.staff} staff · ${d.company.sizeBand}` : d.company.sizeBand || "—") : "—",
        signals: d.company?.signals.map((s) => `${s.text} · ${s.when}`) ?? [], website: d.company?.website ?? null,
        insight, hot: ai?.hot ? ai.hot.reasons.join(" · ") : "", optedOut: d.optedOut, forecast: l.forecast, closeOn: l.closeOn }}
      assistant={d.optedOut ? null : assistant}
      meeting={{ calendar, meetings, blocked, connectError }}
      history={d.activity.map((a) => ({ id: a.id, when: whenWithTime(a.at), text: [S.KIND_LABEL[a.kind] ?? a.kind, a.callResult ? S.CALL_RESULT_LABEL[a.callResult] : "", a.outcome ? S.OUTCOME_LABEL[a.outcome] : "", a.notes].filter(Boolean).join(" · "), by: a.by }))}
      outcomes={S.OUTCOMES.map((o) => [o, S.OUTCOME_LABEL[o]])}
      callResults={S.CALL_RESULTS.map((r) => [r, S.CALL_RESULT_LABEL[r]])}
      forecasts={S.FORECASTS.map((f) => [f, S.FORECAST_LABEL[f]])}
      team={team}
      sequences={sequences}
      email={email}
      calls={calls}
      callSummary={d.optedOut ? null : callSummary}
      isOwner={actor.role === "owner"}
      playbooks={playbooks}
      invoices={invoices}
    />
  );
}
