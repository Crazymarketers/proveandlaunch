/**
 * The sales module's public functions. Pages and other modules import from here only.
 * Every function checks permission on the server and runs inside one business transaction.
 */
export type { Meta, Result } from "./common";
export { UserError } from "./common";
export { searchCompanies, companyDetail, revealContact, revealPhone, checkPhone, revealCost, PHONE_OP, type PhoneRevealed, addToList, lists, listMembers, REFRESH_DAYS, type CompanyRow, type CompanyDetail, type Revealed } from "./prospects";
export { createLead, markOptedOut, logActivity, logActivityIn, moveStage, reassignLead, sellers, teamSales, pipeline, pipelineSummary, type PipelineSummary, leadDetail, dashboard, OUTCOMES, STAGES, OUTCOME_LABEL, STAGE_LABEL, KIND_LABEL, CALL_RESULTS, CALL_RESULT_LABEL, FORECASTS, FORECAST_LABEL, SPEED_TO_LEAD_MINUTES, setForecast, type CallResult, type Forecast, type Outcome, type Stage } from "./leads";
export { getSetup, saveSetup, setupInsights, suppressions, addSuppression, removeSuppression, SECTIONS, SECTION_LABEL, type Section, type Setup } from "./setup";
export { INDUSTRIES, SIZE_BANDS, SIGNALS } from "@/platform/integrations/contract";
export { reassignOpenLeads } from "./repo";
export { exportBook, type ExportActivity, type ExportContact } from "./export";
export { outcomeSummary } from "./insight";
export { transferBook, undoTransfer, continuity, TRANSFER_REASONS, REASON_LABEL, UNDO_DAYS } from "./continuity";
export { findLeadByPhone } from "./calls";
export { audienceFacts, type AudienceFacts } from "./audience";
export { leadFacts, openLeadSignals, type Who, type LeadFacts, type HotInput } from "./assistant";
export { saveSignalSearch, signalSearches, searchMatches, addMatchesToList, setSignalSearchPaused, deleteSignalSearch, unreadNotifications, refreshSignalSearches,
  describe as describeSearch, MAX_SEARCHES, type SavedSearch, type MatchRow, type Cadence } from "./signals";
export { myCalendar, freeTimes, bookMeeting, moveMeeting, cancelMeeting, syncMeetings, syncDueMeetings, meetingTime, DURATIONS, RESPONSE_LABEL, type Meeting } from "./meetings";
export { sequencePanel, sequenceOptions, listSequenceReadiness, sequenceReadiness, startSequence, startSequenceForList, changeSequence, applySequenceEvent, STATUS_LABEL, SEND_RULES, LIST_BATCH, type SequencePanel } from "./sequences";
export { callPanel, startCall, hangUp, callStatus, sendText, callRecording, callTranscript, applyCallEvent, toE164, CALL_CONSUMER, type CallPanel } from "./calls";
export { pendingResearchLists, researchListDetail, updatePlaybook, removeFromResearchList, approveResearchList, approvedPlaybooks, playbookPanel, canReviewResearchLists,
  RESEARCH_LIST_CONSUMER, SIGNAL_CONSUMER, type ResearchListSummary, type ResearchListDetail, type ApprovedPlaybook, type PlaybookEntry, type PanelPlaybook, type BuyerProfile } from "./research";
export { cleanPhrase } from "./phrases";
export { importLeads, parsePeople, splitRow, MAX_IMPORT_ROWS, type ImportSummary, type ImportPerson } from "./import";
export { emailPanel, myMailboxStatus, sendLeadEmail, sendTestEmail, connectMailbox, disconnectMailbox, teamMailboxes, companyMailStatus, checkCompanyMail, disconnectCompanyMail, withFooter, SOURCE_NOTICE, DAILY_LIMITS, DEFAULT_DAILY_LIMIT, type EmailPanel } from "./email";
export { invoicePanel, sendInvoice, voidInvoice, applyPaymentEvent, PAYMENT_CONSUMER, type InvoicePanel } from "./invoices";
export { workLeads, teamSellers, recordSmsConsent, hasSmsConsent, CONSENT_HOW, CONSENT_HOW_LABEL, sendConsentedText, getSetupData, touchesByUser, type WorkLead } from "./workspace";
export { floor, priority, FLOOR_TABS, type FloorLead, type FloorSignal, type FloorTab } from "./floor";
export { inbox, inboxThread, markReplyDone, classifyReply, tabsFor, INBOX_TABS, REPLY_KIND, type InboxItem, type InboxTab, type ReplyKind, type ThreadMessage } from "./inbox";
export { conversations, conversation, phoneSystem, clock, type CallRowView } from "./conversations";
export { meetingBoard, meetingDetail, logMeetingOutcome, sendMeetingReminder, MEETING_OUTCOMES, MEETING_OUTCOME_LABEL, type BoardMeeting, type MeetingOutcome } from "./meeting-board";
export { sequenceLibrary, sequenceEditor, saveSequence, newSequence, setSequenceActive, CHANNEL_LABEL, STOP_RULES, type Library, type LibraryRow, type EnrolmentRow, type SequenceEditor } from "./sequence-library";
export { weekOverview, type WeekOverview, type WeekNumbers, type FloorRow } from "./week";
export { outcomeLedger, roi, signalDetail, setSignalRelevant, dataQuality, checkDomain, emailHealth, salesReports, reviewQueues, continuityInsights, USAGE_LABEL,
  type LedgerRow, type Roi, type SignalDetail, type DataQuality, type DomainCheck, type EmailHealth, type Reports, type ReviewQueue, type MemoryRow, type RiskRow } from "./setup-detail";
