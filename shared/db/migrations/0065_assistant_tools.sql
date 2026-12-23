-- The personal assistant agent's tools (Baaraku Agentic Workforce Blueprint v1.1, approved 2026-12-07) on
-- Console → Integrations. Vendor tools take the platform's key in the vault like every partner ('Platform key');
-- self-hosted tools take an access token for our own service ('Self-hosted'), whose address is a Worker variable
-- (ASSISTANT_<NAME>_URL). Every row starts 'disconnected' and nothing calls these tools for real work yet: the
-- assistant module that uses them is a later build. platform/integrations/assistant-tools.ts holds each tool's
-- licence, pinned version and free check; platform/tests/integrations/assistant-tools.test.ts keeps the two in step.
-- Display names are provider names: console only. Businesses only ever see business_label.
-- Numbered 0065, after 0064_company_mail.

alter table integrations.providers drop constraint providers_category_check;
alter table integrations.providers add constraint providers_category_check
  check (category in ('signals','contacts','verification','voice','ai','payments','ads','research','outreach','calendar','email','assistant'));

insert into integrations.providers(key, display_name, category, status, pillar, business_label, key_type, used_for, backup, sort)
values
  ('assistant_exa', 'Exa', 'assistant', 'disconnected', 'Assistant', 'Assistant research', 'Platform key', 'Web search built for agents, for research and the daily brief', 'None', 200),
  ('assistant_tavily', 'Tavily', 'assistant', 'disconnected', 'Assistant', 'Assistant research', 'Platform key', 'Backup web search for research and the daily brief', 'None', 201),
  ('assistant_composio', 'Composio', 'assistant', 'disconnected', 'Assistant', 'Assistant', 'Platform key', '1,000+ app tools behind one managed login, for actions in other apps', 'None', 202),
  ('assistant_nylas', 'Nylas', 'assistant', 'disconnected', 'Assistant', 'Their email and calendar', 'Platform key', 'One API for Gmail, Microsoft 365, Exchange, iCloud, Yahoo and IMAP mail, calendar and contacts', 'None', 203),
  ('assistant_retell', 'Retell', 'voice', 'disconnected', 'Assistant', 'Assistant voice', 'Platform key', 'Managed AI voice engine for pilot calls', 'None', 204),
  ('assistant_langfuse', 'Langfuse', 'assistant', 'disconnected', 'Assistant', 'Assistant', 'Platform key', 'Tracing and evaluation of every assistant run', 'None', 205),
  ('assistant_slack', 'Slack', 'assistant', 'disconnected', 'Assistant', 'Their team chat', 'Platform key', 'Read and post Slack messages for the person (today Slack only carries our alerts)', 'None', 206),
  ('assistant_asana', 'Asana', 'assistant', 'disconnected', 'Assistant', 'Their task app', 'Platform key', 'Tasks and projects for meeting follow-ups', 'None', 207),
  ('assistant_clickup', 'ClickUp', 'assistant', 'disconnected', 'Assistant', 'Their task app', 'Platform key', 'Tasks and projects for meeting follow-ups', 'None', 208),
  ('assistant_langgraph', 'LangGraph', 'assistant', 'disconnected', 'Assistant', 'Assistant', 'Self-hosted', 'The orchestrator ("Department Head"): turns an outcome into steps, keeps state, checks policy, escalates', 'None', 209),
  ('assistant_agentscope', 'AgentScope', 'assistant', 'disconnected', 'Assistant', 'Assistant', 'Self-hosted', 'Multi-agent runtime with tenants, approvals and voice, trialled against LangGraph', 'None', 210),
  ('assistant_mem0', 'Mem0', 'assistant', 'disconnected', 'Assistant', 'Assistant', 'Self-hosted', 'The assistant''s memory per business, with pgvector in Postgres as the source of truth', 'None', 211),
  ('assistant_docling', 'Docling', 'assistant', 'disconnected', 'Assistant', 'Assistant', 'Self-hosted', 'Reads PDFs and documents locally, so files don''t go to an outside reader', 'None', 212),
  ('assistant_presidio', 'Microsoft Presidio', 'assistant', 'disconnected', 'Assistant', 'Assistant', 'Self-hosted', 'Finds and hides personal and health data before anything goes to an outside model', 'None', 213),
  ('assistant_ragflow', 'RAGFlow', 'assistant', 'disconnected', 'Assistant', 'Assistant', 'Self-hosted', 'Knowledge search over each business''s SOPs, PDFs and sites, citing its source', 'None', 214),
  ('assistant_browser_use', 'browser-use', 'assistant', 'disconnected', 'Assistant', 'Assistant', 'Self-hosted', 'Browser fallback worker for portals with no API (isolated, allowlisted)', 'None', 215),
  ('assistant_stagehand', 'Stagehand', 'assistant', 'disconnected', 'Assistant', 'Assistant', 'Self-hosted', 'Browser fallback worker in TypeScript', 'None', 216),
  ('assistant_open_deep_research', 'Open Deep Research', 'assistant', 'disconnected', 'Assistant', 'Assistant research', 'Self-hosted', 'Research agent for the weekly brief', 'None', 217),
  ('assistant_activepieces', 'Activepieces', 'assistant', 'disconnected', 'Assistant', 'Assistant', 'Self-hosted', 'Workflows with 280+ app steps, usable as assistant tools', 'None', 218),
  ('assistant_chatwoot', 'Chatwoot', 'assistant', 'disconnected', 'Assistant', 'Assistant', 'Self-hosted', 'Shared inbox for the human specialist''s exceptions', 'None', 219),
  ('assistant_pipecat', 'Pipecat', 'voice', 'disconnected', 'Assistant', 'Assistant voice', 'Self-hosted', 'Open-source voice runtime to replace the managed engine at volume (Phase 3)', 'None', 220),
  ('assistant_livekit', 'LiveKit + LiveKit Agents', 'voice', 'disconnected', 'Assistant', 'Assistant voice', 'Self-hosted', 'Open-source real-time voice server and agent framework (Phase 3)', 'None', 221),
  ('assistant_kokoro', 'Kokoro', 'voice', 'disconnected', 'Assistant', 'Assistant voice', 'Self-hosted', 'Low-cost text-to-speech for routine messages (Phase 3)', 'None', 222),
  ('assistant_cosyvoice', 'CosyVoice', 'voice', 'disconnected', 'Assistant', 'Assistant voice', 'Self-hosted', 'Streaming text-to-speech in 9 languages from about 150 ms (Phase 3)', 'None', 223)

on conflict (key) do nothing;
