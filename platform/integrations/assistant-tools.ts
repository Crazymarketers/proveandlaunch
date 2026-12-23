/**
 * The personal assistant agent's tools, from the "Baaraku Agentic Workforce Blueprint" (v1.1, pack 15 Executive /
 * Operations and the shared core it runs on). The person approved the whole list on 2026-12-07, later voice and
 * prompt-tuning items included.
 *
 * Every tool is listed here once, whether it can be connected today or not, with its licence, where it runs and what
 * stands between it and real use. Three kinds:
 *
 *  vendor        hosted by the vendor. The super admin pastes the platform's key on Console → Integrations; it goes
 *                into the vault like every partner key, and a free read with the vendor checks it (red or green).
 *  self_hosted   open-source software that runs on our own server (it can't run inside the Cloudflare Worker). The
 *                service's address is a Worker variable (ASSISTANT_<NAME>_URL, Twelve-Factor config); the access token
 *                is pasted on the console and checked against the service's health address.
 *  library       code that runs inside one of our own jobs (prompt tuning, say) or something we already have. Nothing
 *                to connect, so no partner page: the console lists it for the full picture.
 *
 * Console only, like every provider name: a business or salesperson never sees this list (CLAUDE.md rule 4).
 * Nothing here calls a tool for real work yet: the assistant module that uses them is the next build. This file only
 * knows each tool and checks that its key or service answers.
 */
import "server-only";
import type { Http, HttpResponse } from "./adapters/apollo";
import { getCatalogHttp } from "./catalog";
import { ProviderError } from "./errors";

/** How an assistant tool is provided: a vendor service, a service we host, or a library. */
export type ToolKind = "vendor" | "self_hosted" | "library";
/** now = the blueprint needs it for the assistant today; later = the blueprint plans it for Phase 3 (voice, tuning). */
export type ToolPhase = "now" | "later";
/**
 * How far each tool has got, lowest first. license_checked: licence and terms read. key_check_built: its key can be
 * pasted and checked on the console. service_defined: a pinned image runs it locally (services/assistant). wrapper_needed:
 * it is a code library, so it needs our own small service around it before the console can reach it.
 */
export type ToolStatus = "license_checked" | "key_check_built" | "service_defined" | "wrapper_needed";

/** One tool the personal assistant agents use: who hosts it, its licence, and how far its integration has got. */
export type AssistantTool = {
  /** integrations.providers.key for vendor and self_hosted tools; a plain id for libraries (no provider row). */
  key: string;
  name: string;
  kind: ToolKind;
  phase: ToolPhase;
  /** What it does for the assistant, in plain words (shown on the console). */
  role: string;
  /** Where the blueprint names it. */
  blueprint: string;
  license: {
    /** SPDX id, or "Commercial" for a paid service. */
    spdx: string;
    /** yes: free to use in our product. terms: allowed under the vendor's paid terms, with the note below. */
    commercialUse: "yes" | "yes_core_only" | "terms";
    notes: string;
  };
  /** Where it comes from and the version pinned (package, image or API version), and the day it was checked. */
  upstream: { url: string; pinned: string; checked: string };
  /** Self-hosted only: the Worker variable with its address and the path that answers when it is up. */
  service?: { urlEnv: string; healthPath: string; healthEnv: string };
  status: ToolStatus;
  /** What stands between this tool and real use, plainly. */
  next: string;
};

const CHECKED = "2026-12-07";

/** The blueprint's red list (section 9 and 15): never added, whatever the request. A test keeps them out. */
export const RED_LIST = ["n8n", "Dify", "Windmill", "TEN Framework", "Fish Speech", "Skyvern", "Firecrawl", "Nango"] as const;

const svc = (name: string, healthPath: string) => ({ urlEnv: `ASSISTANT_${name}_URL`, healthPath, healthEnv: `ASSISTANT_${name}_HEALTH_PATH` });

/** Every tool from the agents blueprint, listed even when not built yet, so the console shows what is still owed. */
export const ASSISTANT_TOOLS: readonly AssistantTool[] = [
  // ── Vendor-hosted: key on the console ──────────────────────────────────────────────────────────────────────────
  {
    key: "assistant_exa", name: "Exa", kind: "vendor", phase: "now", role: "Web search built for agents, for research and the daily brief",
    blueprint: "Layer 12 Industry intelligence; section 7", license: { spdx: "Commercial", commercialUse: "terms", notes: "Paid API (per 1,000 requests). Read Exa's API terms on reuse of results before go-live." },
    upstream: { url: "https://exa.ai", pinned: "REST API (websets/v0 for the key check)", checked: CHECKED }, status: "key_check_built",
    next: "Paste the platform's Exa key on the console. The assistant's research skill that calls it is the next build.",
  },
  {
    key: "assistant_tavily", name: "Tavily", kind: "vendor", phase: "now", role: "Backup web search for research and the daily brief",
    blueprint: "Layer 12 Industry intelligence", license: { spdx: "Commercial", commercialUse: "terms", notes: "Paid API with 1,000 free credits a month. Its usage read is limited to 10 calls in 10 minutes." },
    upstream: { url: "https://tavily.com", pinned: "REST API (GET /usage for the key check)", checked: CHECKED }, status: "key_check_built",
    next: "Paste the platform's Tavily key on the console.",
  },
  {
    key: "assistant_composio", name: "Composio", kind: "vendor", phase: "now", role: "1,000+ app tools behind one managed login, for actions in other apps",
    blueprint: "Section 10 Unified connector shortcuts", license: { spdx: "Commercial", commercialUse: "terms", notes: "Paid (pricing changed August 2026). We couldn't confirm its terms let us offer it inside our product to businesses: read the full terms before go-live." },
    upstream: { url: "https://composio.dev", pinned: "REST API v3", checked: CHECKED }, status: "key_check_built",
    next: "Read Composio's full terms on embedding before any business uses it. Then paste the project key.",
  },
  {
    key: "assistant_nylas", name: "Nylas", kind: "vendor", phase: "now", role: "One API for Gmail, Microsoft 365, Exchange, iCloud, Yahoo and IMAP mail, calendar and contacts",
    blueprint: "Section 10; pack 15 Executive / Operations", license: { spdx: "Commercial", commercialUse: "terms", notes: "Paid per connected account. Optional: our own Google, Microsoft and IMAP connections already cover mail and calendar." },
    upstream: { url: "https://www.nylas.com", pinned: "REST API v3 (NYLAS_API_URI picks the US or EU region)", checked: CHECKED }, status: "key_check_built",
    next: "Optional. Paste a Nylas v3 API key only if you want accounts our own mail connections don't cover (iCloud, Yahoo, Exchange on-premises).",
  },
  {
    key: "assistant_retell", name: "Retell", kind: "vendor", phase: "now", role: "Managed AI voice engine for pilot calls",
    blueprint: "Section 6 Voice engines; open item 3", license: { spdx: "Commercial", commercialUse: "terms", notes: "Paid per minute. Self-serve BAA. AI voices count as artificial voices under the TCPA: outbound calls need prior consent." },
    upstream: { url: "https://www.retellai.com", pinned: "REST API (GET /list-agents for the key check)", checked: CHECKED }, status: "key_check_built",
    next: "Paste the platform's Retell key. Consent and quiet-hours checks are enforced centrally before any call (blueprint section 18).",
  },
  {
    key: "assistant_langfuse", name: "Langfuse", kind: "vendor", phase: "now", role: "Tracing and evaluation of every assistant run",
    blueprint: "Layer 8 Evaluation and learning", license: { spdx: "MIT", commercialUse: "yes_core_only", notes: "Cloud for now. The core is MIT and can be self-hosted later; the /ee folders need a paid licence key and are never used." },
    upstream: { url: "https://langfuse.com", pinned: "Public API (LANGFUSE_HOST picks the region)", checked: CHECKED }, status: "key_check_built",
    next: "Paste the project's keys as public:secret (pk-lf-…:sk-lf-…). Set LANGFUSE_HOST for the US region.",
  },
  {
    key: "assistant_slack", name: "Slack", kind: "vendor", phase: "now", role: "Read and post Slack messages for the person (today Slack only carries our alerts)",
    blueprint: "Pack 15 systems", license: { spdx: "Commercial", commercialUse: "terms", notes: "Slack API terms. Distributing the app to other workspaces needs Slack Marketplace review." },
    upstream: { url: "https://api.slack.com", pinned: "Web API (auth.test for the key check)", checked: CHECKED }, status: "key_check_built",
    next: "Paste a bot token (xoxb-…) for our own workspace. Per-business sign-in comes with the assistant module.",
  },
  {
    key: "assistant_asana", name: "Asana", kind: "vendor", phase: "now", role: "Tasks and projects for meeting follow-ups",
    blueprint: "Pack 15 systems; Admin skills", license: { spdx: "Commercial", commercialUse: "terms", notes: "Asana API terms." },
    upstream: { url: "https://developers.asana.com", pinned: "REST API 1.0 (GET /users/me for the key check)", checked: CHECKED }, status: "key_check_built",
    next: "Paste a personal access token for our own workspace. Per-business sign-in comes with the assistant module.",
  },
  {
    key: "assistant_clickup", name: "ClickUp", kind: "vendor", phase: "now", role: "Tasks and projects for meeting follow-ups",
    blueprint: "Pack 15 systems; Admin skills", license: { spdx: "Commercial", commercialUse: "terms", notes: "ClickUp API terms." },
    upstream: { url: "https://developer.clickup.com", pinned: "REST API v2 (GET /user for the key check)", checked: CHECKED }, status: "key_check_built",
    next: "Paste a personal API token (pk_…). Per-business sign-in comes with the assistant module.",
  },
  // ── Self-hosted: runs on our own server; address in the Worker, token on the console ─────────────────────────
  {
    key: "assistant_langgraph", name: "LangGraph", kind: "self_hosted", phase: "now", role: "The orchestrator (\"Department Head\"): turns an outcome into steps, keeps state, checks policy, escalates",
    blueprint: "Layer 1 Department Head", license: { spdx: "MIT", commercialUse: "yes", notes: "The open-source library only, not the paid LangGraph Platform." },
    upstream: { url: "https://pypi.org/project/langgraph/", pinned: "langgraph 1.2.25", checked: CHECKED }, service: svc("LANGGRAPH", "/health"), status: "wrapper_needed",
    next: "Build our orchestrator service on LangGraph (Postgres state, /health), then set ASSISTANT_LANGGRAPH_URL.",
  },
  {
    key: "assistant_agentscope", name: "AgentScope", kind: "self_hosted", phase: "now", role: "Multi-agent runtime with tenants, approvals and voice, trialled against LangGraph",
    blueprint: "Section 2 Orchestration; open item 4", license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "" },
    upstream: { url: "https://pypi.org/project/agentscope/", pinned: "agentscope 2.0.12", checked: CHECKED }, service: svc("AGENTSCOPE", "/health"), status: "wrapper_needed",
    next: "Short Phase 0 trial against LangGraph. Keep whichever wins.",
  },
  {
    key: "assistant_mem0", name: "Mem0", kind: "self_hosted", phase: "now", role: "The assistant's memory per business, with pgvector in Postgres as the source of truth",
    blueprint: "Layer 2 Tenant memory", license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "The open-source server, not Mem0's hosted platform." },
    upstream: { url: "https://pypi.org/project/mem0ai/", pinned: "mem0ai 2.2.1", checked: CHECKED }, service: svc("MEM0", "/health"), status: "wrapper_needed",
    next: "Wrap mem0ai 2.2.1 in our own small service on pgvector. Mem0's published server image is arm64-only and last updated September 2025, so we don't run it. Memory is kept apart per business before real use.",
  },
  {
    key: "assistant_docling", name: "Docling", kind: "self_hosted", phase: "now", role: "Reads PDFs and documents locally, so files don't go to an outside reader",
    blueprint: "Layer 3 Knowledge and documents", license: { spdx: "MIT", commercialUse: "yes", notes: "" },
    upstream: { url: "https://github.com/docling-project/docling-serve", pinned: "ghcr.io/docling-project/docling-serve-cpu:v1.41.0", checked: CHECKED }, service: svc("DOCLING", "/health"), status: "service_defined",
    next: "Run it (profile docling) and set ASSISTANT_DOCLING_URL.",
  },
  {
    key: "assistant_presidio", name: "Microsoft Presidio", kind: "self_hosted", phase: "now", role: "Finds and hides personal and health data before anything goes to an outside model",
    blueprint: "Layer 4 Policy and compliance; Privacy Shield", license: { spdx: "MIT", commercialUse: "yes", notes: "Analyzer and anonymizer images." },
    upstream: { url: "https://github.com/microsoft/presidio", pinned: "mcr.microsoft.com/presidio-analyzer:2.2.362 + presidio-anonymizer:2.2.362", checked: CHECKED }, service: svc("PRESIDIO", "/health"), status: "service_defined",
    next: "Run it (profile presidio) and set ASSISTANT_PRESIDIO_URL (the analyzer) and ASSISTANT_PRESIDIO_ANONYMIZER_URL.",
  },
  {
    key: "assistant_ragflow", name: "RAGFlow", kind: "self_hosted", phase: "now", role: "Knowledge search over each business's SOPs, PDFs and sites, citing its source",
    blueprint: "Layer 3 Knowledge and documents", license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "Heavy: needs Elasticsearch (or Infinity), MySQL, MinIO and Redis." },
    upstream: { url: "https://hub.docker.com/r/infiniflow/ragflow", pinned: "infiniflow/ragflow:v1.0.0", checked: CHECKED }, service: svc("RAGFLOW", "/"), status: "license_checked",
    next: "Run RAGFlow's own docker compose at v1.0.0 on a server with 16 GB+ memory, then set ASSISTANT_RAGFLOW_URL.",
  },
  {
    key: "assistant_browser_use", name: "browser-use", kind: "self_hosted", phase: "now", role: "Browser fallback worker for portals with no API (isolated, allowlisted)",
    blueprint: "Section 2 Browser worker; section 8", license: { spdx: "MIT", commercialUse: "yes", notes: "Browser automation is a controlled fallback, never the default (section 18)." },
    upstream: { url: "https://pypi.org/project/browser-use/", pinned: "browser-use 1.0.9", checked: CHECKED }, service: svc("BROWSER_USE", "/health"), status: "wrapper_needed",
    next: "Build an isolated worker service (allowlist, evidence capture, /health).",
  },
  {
    key: "assistant_stagehand", name: "Stagehand", kind: "self_hosted", phase: "now", role: "Browser fallback worker in TypeScript",
    blueprint: "Section 2 Browser worker", license: { spdx: "MIT", commercialUse: "yes", notes: "" },
    upstream: { url: "https://www.npmjs.com/package/@browserbasehq/stagehand", pinned: "@browserbasehq/stagehand 4.5.0", checked: CHECKED }, service: svc("STAGEHAND", "/health"), status: "wrapper_needed",
    next: "Needs a real browser, so it runs as a worker service (or on Cloudflare Browser Rendering, to be checked).",
  },
  {
    key: "assistant_open_deep_research", name: "Open Deep Research", kind: "self_hosted", phase: "now", role: "Research agent for the weekly brief",
    blueprint: "Layer 12 Industry intelligence", license: { spdx: "MIT", commercialUse: "yes", notes: "LangChain's open repository; not on PyPI." },
    upstream: { url: "https://github.com/langchain-ai/open_deep_research", pinned: "main (commit to pin when the service is built)", checked: CHECKED }, service: svc("OPEN_DEEP_RESEARCH", "/health"), status: "wrapper_needed",
    next: "Pin a commit and wrap it as a service that uses Exa or Tavily through our keys.",
  },
  {
    key: "assistant_activepieces", name: "Activepieces", kind: "self_hosted", phase: "now", role: "Workflows with 280+ app steps, usable as assistant tools",
    blueprint: "Section 2 Workflow automation; section 14", license: { spdx: "MIT", commercialUse: "yes_core_only", notes: "MIT core only; the enterprise folders are never used. Replaces n8n (red list)." },
    upstream: { url: "https://hub.docker.com/r/activepieces/activepieces", pinned: "activepieces/activepieces:0.94.0", checked: CHECKED }, service: svc("ACTIVEPIECES", "/api/v1/flags"), status: "service_defined",
    next: "Run it (profile activepieces) and set ASSISTANT_ACTIVEPIECES_URL.",
  },
  {
    key: "assistant_chatwoot", name: "Chatwoot", kind: "self_hosted", phase: "now", role: "Shared inbox for the human specialist's exceptions",
    blueprint: "Layer 10 Human Specialist queue", license: { spdx: "MIT", commercialUse: "yes_core_only", notes: "Community edition image (-ce) only, so no enterprise code is run." },
    upstream: { url: "https://hub.docker.com/r/chatwoot/chatwoot", pinned: "chatwoot/chatwoot:v4.20.3-ce", checked: CHECKED }, service: svc("CHATWOOT", "/api"), status: "service_defined",
    next: "Run it (profile chatwoot) and set ASSISTANT_CHATWOOT_URL.",
  },
  // ── Later (Phase 3): open voice ─────────────────────────────────────────────────────────────────────────────
  {
    key: "assistant_pipecat", name: "Pipecat", kind: "self_hosted", phase: "later", role: "Open-source voice runtime to replace the managed engine at volume",
    blueprint: "Section 6 Voice engines; Phase 3", license: { spdx: "BSD-2-Clause", commercialUse: "yes", notes: "" },
    upstream: { url: "https://pypi.org/project/pipecat-ai/", pinned: "pipecat-ai 1.18.0", checked: CHECKED }, service: svc("PIPECAT", "/health"), status: "wrapper_needed",
    next: "Phase 3: a voice service on Pipecat with the same contract as Retell.",
  },
  {
    key: "assistant_livekit", name: "LiveKit + LiveKit Agents", kind: "self_hosted", phase: "later", role: "Open-source real-time voice server and agent framework",
    blueprint: "Section 6 Voice engines; Phase 3", license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "Server and livekit-agents 1.9.1 both Apache-2.0." },
    upstream: { url: "https://hub.docker.com/r/livekit/livekit-server", pinned: "livekit/livekit-server:v1.13.11", checked: CHECKED }, service: svc("LIVEKIT", "/"), status: "service_defined",
    next: "Phase 3. Run the server (profile livekit); the agent worker on livekit-agents is still to build.",
  },
  {
    key: "assistant_kokoro", name: "Kokoro", kind: "self_hosted", phase: "later", role: "Low-cost text-to-speech for routine messages",
    blueprint: "Section 5 Communications; section 14", license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "Model Apache-2.0 (kokoro 0.9.4); served by Kokoro-FastAPI (Apache-2.0)." },
    upstream: { url: "https://github.com/remsky/Kokoro-FastAPI", pinned: "ghcr.io/remsky/kokoro-fastapi-cpu:v0.10.0", checked: CHECKED }, service: svc("KOKORO", "/health"), status: "service_defined",
    next: "Phase 3. Run it (profile kokoro) and set ASSISTANT_KOKORO_URL.",
  },
  {
    key: "assistant_cosyvoice", name: "CosyVoice", kind: "self_hosted", phase: "later", role: "Streaming text-to-speech in 9 languages from about 150 ms",
    blueprint: "Section 9; section 14", license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "Check each model file's own licence when it is downloaded." },
    upstream: { url: "https://github.com/FunAudioLLM/CosyVoice", pinned: "main (commit to pin when the service is built)", checked: CHECKED }, service: svc("COSYVOICE", "/health"), status: "wrapper_needed",
    next: "Phase 3. Pin a commit and wrap it as a speech service (GPU recommended).",
  },
  // ── Libraries and what we already have: nothing to connect ─────────────────────────────────────────────────
  {
    key: "dspy", name: "DSPy", kind: "library", phase: "later", role: "Proposes better prompts, used only behind fixed tests, canary and rollback",
    blueprint: "Layer 8 Evaluation and learning; Phase 3", license: { spdx: "MIT", commercialUse: "yes", notes: "" },
    upstream: { url: "https://pypi.org/project/dspy/", pinned: "dspy 3.5.0", checked: CHECKED }, status: "license_checked",
    next: "Phase 3: runs inside the offline evaluation job. No console key.",
  },
  {
    key: "gepa", name: "GEPA", kind: "library", phase: "later", role: "Prompt evolution, same gates as DSPy",
    blueprint: "Layer 8 Evaluation and learning; Phase 3", license: { spdx: "MIT", commercialUse: "yes", notes: "" },
    upstream: { url: "https://pypi.org/project/gepa/", pinned: "gepa 0.1.4", checked: CHECKED }, status: "license_checked",
    next: "Phase 3: runs inside the offline evaluation job. No console key.",
  },
  {
    key: "graphiti", name: "Graphiti + Neo4j", kind: "library", phase: "now", role: "\"What changed and when\" memory, alongside Mem0",
    blueprint: "Layer 2 Tenant memory", license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "Already in use for the research engines' memory (graphiti-core 0.32.1, Neo4j community)." },
    upstream: { url: "https://pypi.org/project/graphiti-core/", pinned: "graphiti-core 0.32.1", checked: CHECKED }, status: "license_checked",
    next: "Already chosen. The assistant reuses the same pattern; nothing new to connect.",
  },
  {
    key: "pgvector", name: "pgvector (Postgres)", kind: "library", phase: "now", role: "Vector search in our own Supabase Postgres, the memory's source of truth",
    blueprint: "Layer 2 Tenant memory", license: { spdx: "PostgreSQL", commercialUse: "yes", notes: "A Supabase extension; switched on with a migration when the assistant module is built." },
    upstream: { url: "https://github.com/pgvector/pgvector", pinned: "Supabase's bundled pgvector", checked: CHECKED }, status: "license_checked",
    next: "Turn the extension on in the assistant module's first migration, with row-level security per business.",
  },
  {
    key: "microsoft_teams", name: "Microsoft Teams messages", kind: "library", phase: "now", role: "Read and post Teams messages for the person",
    blueprint: "Pack 15 systems", license: { spdx: "Commercial", commercialUse: "terms", notes: "Microsoft Graph terms. Uses the Microsoft 365 app we already have, with extra permissions." },
    upstream: { url: "https://learn.microsoft.com/graph/teams-concept-overview", pinned: "Microsoft Graph v1.0", checked: CHECKED }, status: "license_checked",
    next: "No new key: add the Teams permissions (Chat.ReadWrite, ChannelMessage.Send) to the existing Microsoft 365 app when the assistant module is built.",
  },
];

const byKey = new Map(ASSISTANT_TOOLS.map((t) => [t.key, t]));
/** A tool by its key, or null. */
export const assistantTool = (key: string): AssistantTool | null => byKey.get(key) ?? null;
/** Tools that have a partner page and take a key or token on the console (vendor and self-hosted). */
export const isAssistantPartner = (key: string): boolean => { const t = byKey.get(key); return !!t && t.kind !== "library"; };

// ── Checks ───────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The fetch the checks use: the injected test transport, or the real fetch with redirects off. A key is never sent on
 * to wherever a redirect points, and a self-hosted address can't bounce the check to somewhere else.
 */
const transport = (): Http => getCatalogHttp() ?? ((url, init) => fetch(url, { ...init, redirect: "manual" }) as unknown as Promise<HttpResponse>);

type Req = { url: string; method?: "GET" | "POST"; headers: Record<string, string> };

/** One request; network failures and timeouts become ProviderErrors in our words. */
async function ask(name: string, r: Req, signal: AbortSignal): Promise<{ status: number; text: string }> {
  try {
    const res = await transport()(r.url, { method: r.method ?? "GET", signal, headers: { accept: "application/json", ...r.headers } });
    return { status: res.status, text: await res.text() };
  } catch {
    if (signal.aborted) throw new ProviderError("timeout", `${name} took too long to answer`);
    throw new ProviderError("network", `Could not reach ${name}`);
  }
}

/**
 * Turns an answer into our failure kinds. Only a clear "who are you" (401, and 403 where the vendor uses it for a bad
 * key) counts as refused: these checks were written without live access to every vendor's docs, so any other answer
 * is reported as "couldn't check", which saves the key unchecked instead of wrongly refusing a good one. The message
 * deliberately avoids the "answered 4xx" wording that key-check.ts treats as a refusal.
 */
function judge(name: string, status: number, refuse403: boolean): void {
  if (status === 401 || (refuse403 && status === 403)) throw new ProviderError("auth", `${name} answered ${status}`);
  if (status === 402) throw new ProviderError("auth", `${name} answered 402 out of credits`);
  if (status === 429) throw new ProviderError("rate_limited", `${name} is busy`);
  if (status >= 500) throw new ProviderError("server", `${name} answered ${status}`);
  if (status >= 300 && status < 400) throw new ProviderError("bad_request", `${name} sent the check somewhere else (a redirect, code ${status}), so the key couldn’t be checked. Check the address`);
  if (status < 200 || status >= 300) throw new ProviderError("bad_request", `${name} gave an answer we didn’t expect (code ${status}), so the key couldn’t be checked`);
}

const json = (text: string): Record<string, unknown> => { try { const v = JSON.parse(text); return v && typeof v === "object" ? v : {}; } catch { return {}; } };

/** An https address from the environment, or the default; refuses anything that isn't a plain https origin. */
function hostFrom(envName: string, fallback: string, env: Record<string, string | undefined>): string {
  const raw = (env[envName] ?? "").trim() || fallback;
  let u: URL;
  try { u = new URL(raw); } catch { throw new ProviderError("bad_request", `${envName} isn’t a valid address. Use one like ${fallback}`); }
  if (u.protocol !== "https:" || u.username || u.password) throw new ProviderError("bad_request", `${envName} must be an https address with no name or password in it, like ${fallback}`);
  return u.origin;
}

type VendorCheck = (secret: string, signal: AbortSignal, env: Record<string, string | undefined>) => Promise<string>;

/** Free reads, one per vendor: they list or describe the account and never spend credits or send anything. */
const VENDOR_CHECKS: Record<string, VendorCheck> = {
  assistant_exa: async (s, signal) => {
    const r = await ask("Exa", { url: "https://api.exa.ai/websets/v0/websets?limit=1", headers: { "x-api-key": s } }, signal);
    judge("Exa", r.status, true);
    return "Key works";
  },
  assistant_tavily: async (s, signal) => {
    const r = await ask("Tavily", { url: "https://api.tavily.com/usage", headers: { authorization: `Bearer ${s}` } }, signal);
    judge("Tavily", r.status, false);
    const key = json(r.text).key as { usage?: unknown; limit?: unknown } | undefined;
    return typeof key?.usage === "number" && typeof key?.limit === "number" ? `Key works · ${key.usage} of ${key.limit} credits used` : "Key works";
  },
  assistant_composio: async (s, signal) => {
    const r = await ask("Composio", { url: "https://backend.composio.dev/api/v3/auth_configs?limit=1", headers: { "x-api-key": s } }, signal);
    judge("Composio", r.status, true);
    return "Key works";
  },
  assistant_nylas: async (s, signal, env) => {
    const base = hostFrom("NYLAS_API_URI", "https://api.us.nylas.com", env);
    if (!["https://api.us.nylas.com", "https://api.eu.nylas.com"].includes(base)) throw new ProviderError("bad_request", "NYLAS_API_URI must be https://api.us.nylas.com or https://api.eu.nylas.com");
    const r = await ask("Nylas", { url: `${base}/v3/grants?limit=1`, headers: { authorization: `Bearer ${s}` } }, signal);
    judge("Nylas", r.status, false);
    return base.includes(".eu.") ? "Key works · EU region" : "Key works · US region";
  },
  assistant_retell: async (s, signal) => {
    const r = await ask("Retell", { url: "https://api.retellai.com/list-agents", headers: { authorization: `Bearer ${s}` } }, signal);
    judge("Retell", r.status, false);
    let n: number | null = null;
    try { const v = JSON.parse(r.text); if (Array.isArray(v)) n = v.length; } catch { /* not JSON */ }
    return n == null ? "Key works" : `Key works · ${n} agent${n === 1 ? "" : "s"}`;
  },
  assistant_langfuse: async (s, signal, env) => {
    const [pub, sec, ...rest] = s.split(":");
    if (!pub || !sec || rest.length || !pub.startsWith("pk-lf-") || !sec.startsWith("sk-lf-"))
      throw new ProviderError("bad_request", "Paste both Langfuse keys as public:secret, like pk-lf-…:sk-lf-…");
    const base = hostFrom("LANGFUSE_HOST", "https://cloud.langfuse.com", env);
    const basic = Buffer.from(`${pub}:${sec}`).toString("base64");
    const r = await ask("Langfuse", { url: `${base}/api/public/projects`, headers: { authorization: `Basic ${basic}` } }, signal);
    judge("Langfuse", r.status, true);
    return "Keys work";
  },
  assistant_slack: async (s, signal) => {
    // Slack answers 200 to everything and puts the result in the body.
    const r = await ask("Slack", { url: "https://slack.com/api/auth.test", method: "POST", headers: { authorization: `Bearer ${s}` } }, signal);
    judge("Slack", r.status, false);
    const b = json(r.text);
    if (b.ok === true) return "Token works";
    const err = typeof b.error === "string" ? b.error : "";
    if (["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"].includes(err)) throw new ProviderError("auth", `Slack answered 401 ${err}`);
    if (err === "ratelimited") throw new ProviderError("rate_limited", "Slack is busy");
    throw new ProviderError("bad_request", "Slack gave an answer we didn’t expect, so the token couldn’t be checked");
  },
  assistant_asana: async (s, signal) => {
    const r = await ask("Asana", { url: "https://app.asana.com/api/1.0/users/me", headers: { authorization: `Bearer ${s}` } }, signal);
    judge("Asana", r.status, false);
    return "Token works";
  },
  assistant_clickup: async (s, signal) => {
    // ClickUp takes the personal token itself in the Authorization header, with no "Bearer".
    const r = await ask("ClickUp", { url: "https://api.clickup.com/api/v2/user", headers: { authorization: s } }, signal);
    judge("ClickUp", r.status, false);
    return "Token works";
  },
};

/**
 * A self-hosted service's address from its Worker variable. https only in production; plain http is allowed for
 * localhost and 127.0.0.1 outside production (the owner's Mac). No name or password in the address, ever.
 */
export function serviceAddress(t: AssistantTool, env: Record<string, string | undefined> = process.env): { url: string } | { problem: string } {
  const s = t.service!;
  const raw = (env[s.urlEnv] ?? "").trim();
  if (!raw) return { problem: `Add ${s.urlEnv} (the address where ${t.name} runs) in Cloudflare → Workers → proveandlaunch → Settings → Variables and secrets. Then check the token again. You can still connect the token now.` };
  let u: URL;
  try { u = new URL(raw); } catch { return { problem: `${s.urlEnv} isn’t a valid address. Use one like https://${t.key.replace("assistant_", "").replace(/_/g, "-")}.example.com` }; }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  const httpOk = u.protocol === "http:" && local && env.NODE_ENV !== "production";
  if ((u.protocol !== "https:" && !httpOk) || u.username || u.password || u.search || u.hash)
    return { problem: `${s.urlEnv} must be an https address with no name, password, ? or # in it (plain http only for localhost outside production)` };
  const path = ((env[s.healthEnv] ?? "").trim() || s.healthPath);
  if (!path.startsWith("/") || path.startsWith("//") || /[?#\s]/.test(path)) return { problem: `${s.healthEnv} must be a plain path starting with /` };
  return { url: u.origin + u.pathname.replace(/\/$/, "") + (path === "/" ? "/" : path) };
}

/** Pings a self-hosted service's health address with the pasted token. Nothing else is sent; the body isn't read back. */
async function checkService(t: AssistantTool, secret: string, signal: AbortSignal, env: Record<string, string | undefined>): Promise<string> {
  const a = serviceAddress(t, env);
  if ("problem" in a) throw new ProviderError("bad_request", a.problem);
  const r = await ask(t.name, { url: a.url, headers: { authorization: `Bearer ${secret}` } }, signal);
  judge(t.name, r.status, true);
  return `${t.name} is up`;
}

/**
 * Checks a pasted key or token for an assistant tool: a vendor's free account read, or a self-hosted service's health
 * address. Returns a short plain note; throws ProviderError ("auth" when refused). key-check.ts turns it into the
 * console's red, green or "couldn't check". The key is never logged or returned.
 */
export async function checkAssistantKey(key: string, secret: string, signal: AbortSignal, env: Record<string, string | undefined> = process.env): Promise<string> {
  const t = assistantTool(key);
  if (!t || t.kind === "library") throw new ProviderError("unsupported", "Nothing to check");
  if (t.kind === "self_hosted") return checkService(t, secret, signal, env);
  const check = VENDOR_CHECKS[key];
  if (!check) throw new ProviderError("unsupported", "Nothing to check");
  return check(secret, signal, env);
}

/** What the console shows about a tool besides its key: where it runs, its licence and, for a service, its address. */
export function assistantInfo(key: string, env: Record<string, string | undefined> = process.env): (readonly [string, string])[] | null {
  const t = assistantTool(key);
  if (!t) return null;
  const rows: (readonly [string, string])[] = [
    ["Runs on", t.kind === "vendor" ? `${t.name}’s servers` : t.kind === "self_hosted" ? "Our own server" : "Inside our app"],
    ["Licence", t.license.spdx === "Commercial" ? "Paid service" : t.license.spdx],
    ["Pinned", t.upstream.pinned],
  ];
  if (t.service) {
    const a = serviceAddress(t, env);
    rows.push(["Address", "url" in a ? `${t.service.urlEnv} set` : `${t.service.urlEnv} not set`]);
  }
  return rows;
}
