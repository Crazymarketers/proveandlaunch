/**
 * Every simulation engine the integration brief names, whether it runs today or not, with where it comes from, its
 * licence, which research product it serves, and how far its integration has got. No engine is ever dropped from this
 * list: a blocked one stays, with the precise blocker. ENGINE-REGISTRY.json (repo root) is generated from it
 * (`npm run engines:registry`) and a test fails if the two drift apart.
 *
 * Internal data, like provider names: shown on the super admin console only, never to a business or salesperson.
 *
 * Status ladder (from the brief): discovered → license_verified → acquired → adapter_built → smoke_tested →
 * e2e_tested → benchmarked, or blocked. "smoke_tested" means a real run in the engine's own image; "e2e_tested" means
 * a real-model run through the app's flow; a mock response never counts.
 */
import type { ModelType } from "./types";

/** The four research products as the registry names them. */
export const PRODUCTS = ["ad", "idea", "reaction", "market"] as const;
/** The research product an engine serves (ad, idea, reaction, market). */
export type Product = (typeof PRODUCTS)[number];
/** How far an engine's integration has got, in the brief's order. A mock response never counts as tested. */
export const STATUS = ["discovered", "license_verified", "acquired", "adapter_built", "smoke_tested", "e2e_tested", "benchmarked", "blocked"] as const;
/** One step of the status ladder. */
export type EngineStatus = (typeof STATUS)[number];

/** One engine in the registry: where it comes from, its licence, the product it serves and its status. */
export type EngineEntry = {
  /** Internal key, also the adapter key in ENGINE_FACTORIES and research.engines (when it has an adapter). */
  id: string;
  name: string;
  upstream: { url: string | null; ref: string | null; commit: string | null; checked: string };
  license: { spdx: string | null; commercialUse: "yes" | "yes_copyleft_service" | "no" | "unknown"; notes: string };
  /** Research products it serves; "orchestration" is infrastructure, never a behavioural validator. */
  products: (Product | "orchestration")[];
  role: "primary" | "secondary" | "orchestration" | "blocked";
  /** App research models it can run today (through its adapter). Empty until an adapter exists. */
  runs: ModelType[];
  /** Engine service scenario names it offers. */
  scenarios: string[];
  /** Env var holding its service URL (RESEARCH_<KEY>_URL), when it is a service. */
  urlEnv: string | null;
  how: "submodule" | "vendored" | "pinned_package" | "none";
  modalities: ("text" | "image" | "video" | "audio" | "geo")[];
  resources: { llm: "required" | "optional" | "none"; gpu: boolean; note: string };
  status: EngineStatus;
  /** What stands between this engine and the next status (or why it is blocked), and the lawful alternative. */
  next: string;
  /** Engines whose results are not independent evidence from this one (shared code or data). */
  sharesWith: string[];
};

const CHECKED = "2026-12-05";

/**
 * Every engine the simulation brief names, including blocked ones with their blocker, so none is forgotten. Console
 * only.
 */
export const ENGINE_REGISTRY: readonly EngineEntry[] = [
  {
    id: "tinytroupe", name: "TinyTroupe", upstream: { url: "https://github.com/microsoft/TinyTroupe", ref: "v0.7.0", commit: "a6244b358a1fe1c71bf751f7ba0f8dfa368ec5a4", checked: "2026-12-04" },
    license: { spdx: "MIT", commercialUse: "yes", notes: "Wrapper Apache-2.0." }, products: ["ad", "idea"], role: "primary", runs: ["ad_test"],
    scenarios: ["focus_group", "ad_test"], urlEnv: "RESEARCH_TINYTROUPE_URL", how: "submodule", modalities: ["text", "image", "video", "audio"],
    resources: { llm: "required", gpu: false, note: "One run at a time per service. Video and audio are seen and heard by the media service first (storyboard + transcript); needs an image-capable model." }, status: "adapter_built",
    next: "Real-model run (owner's Mac, Ollama, with a vision model for image and video ads).", sharesWith: [],
  },
  {
    id: "concordia", name: "Concordia", upstream: { url: "https://github.com/google-deepmind/concordia", ref: "v2.4.0", commit: "702998f57da71f87bf4e607abc1325ee51cca21f", checked: "2026-12-04" },
    license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "Wrapper Apache-2.0." }, products: ["idea", "reaction"], role: "primary", runs: ["idea_test"],
    scenarios: ["buyer_conversation", "idea_test"], urlEnv: "RESEARCH_CONCORDIA_URL", how: "submodule", modalities: ["text"],
    resources: { llm: "required", gpu: false, note: "Hashed embeddings: no embedding model needed." }, status: "e2e_tested",
    next: "Passed a real-model Idea test on qwen2.5:7b (Ollama, owner's Mac, 2026-12-05): 12 people, 781 s. Benchmark against SOTOPIA once added.", sharesWith: [],
  },
  {
    id: "mirofish", name: "MiroFish engine", upstream: { url: "https://github.com/666ghj/MiroFish", ref: "main after v0.1.2", commit: "7657031ac01184afe2cb220f5ee3545573b5e843", checked: "2026-12-04" },
    license: { spdx: "AGPL-3.0-only", commercialUse: "yes_copyleft_service", notes: "Separate service, wrapper AGPL-3.0 and published; app talks HTTP only. Lawyer view on AGPL §13 still owed." },
    products: ["reaction"], role: "primary", runs: ["reaction"], scenarios: ["ontology", "graph", "reaction"], urlEnv: "RESEARCH_MIROFISH_URL", how: "vendored",
    modalities: ["text"], resources: { llm: "required", gpu: false, note: "Graph memory: self-hosted Graphiti + Neo4j. Reaction also needs RESEARCH_REACTION_LIVE=true." },
    status: "e2e_tested",
    next: "Passed a real-model Reaction run on qwen2.5:7b (owner's Mac, 2026-12-05): 6 people, 3 rounds, 484 s. The engine's own OASIS social-platform simulation ('simulate') waits on its pinned vulnerable packages (camel-oasis 0.2.5) being re-pinned.",
    sharesWith: ["oasis"],
  },
  {
    id: "agentsociety", name: "AgentSociety 2", upstream: { url: "https://github.com/tsinghua-fib-lab/AgentSociety", ref: "agentsociety2 2.12.0", commit: "e7186aad430e4c392b6d1c252120bffea8d9c900", checked: CHECKED },
    license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "packages/agentsociety2 only; the repo's commercial folder is never copied. AgentSociety v1 (packages/agentsociety) not used: v2 is the maintained line." },
    products: ["market"], role: "primary", runs: ["market"], scenarios: ["public_goods", "market_entry"], urlEnv: "RESEARCH_AGENTSOCIETY_URL", how: "vendored",
    modalities: ["text"], resources: { llm: "required", gpu: false, note: "Its env router executes model-written code; market_entry doesn't use it." }, status: "e2e_tested",
    next: "Passed a real-model Market run on qwen2.5:7b (owner's Mac, 2026-12-05): 12 people, 623 s. Benchmark against Mesa on the same brief.", sharesWith: [],
  },
  {
    id: "mesa", name: "Mesa", upstream: { url: "https://github.com/projectmesa/mesa", ref: "3.5.4 (PyPI)", commit: "e5c316ca2443ce4c550e14b6a164e2d400f8c8a6", checked: CHECKED },
    license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "Pinned PyPI package, unmodified. Wrapper Apache-2.0." },
    products: ["market"], role: "secondary", runs: ["market"], scenarios: ["market_entry", "adoption"], urlEnv: "RESEARCH_MESA_URL", how: "pinned_package",
    modalities: ["text"], resources: { llm: "optional", gpu: false, note: "'adoption' needs no model; market_entry uses the model for participants' views only." },
    status: "e2e_tested", next: "Passed a real-model Market run on qwen2.5:7b (owner's Mac, 2026-12-05): 12 people, 384 s. Benchmark against AgentSociety on the same brief.", sharesWith: [],
  },
  {
    id: "socioverse", name: "SocioVerse", upstream: { url: "https://github.com/FudanDISC/SocioVerse", ref: "main", commit: "cd1538e99d1781a97583a99c04e86782fb6157ce", checked: CHECKED },
    license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "Code only. Its user pool (X and Rednote users with inferred gender, age, education, consumption) is not used: real people's profiles with inferred sensitive attributes." },
    products: ["ad", "idea", "reaction", "market"], role: "secondary", runs: [], scenarios: [], urlEnv: null, how: "none", modalities: ["text"],
    resources: { llm: "required", gpu: false, note: "Mostly evaluation scripts around a user pool." }, status: "license_verified",
    next: "Adopt its demographic-grounding method with our own evidence-based personas (shared research layer), not its user pool.", sharesWith: [],
  },
  {
    id: "sotopia", name: "SOTOPIA", upstream: { url: "https://github.com/sotopia-lab/sotopia", ref: "main", commit: "a0aaafb440e570e5e61b7c44a44e5e417c545383", checked: CHECKED },
    license: { spdx: "MIT", commercialUse: "yes", notes: "Check its Hugging Face scenario datasets' licences before using them; ours are generated." },
    products: ["idea"], role: "secondary", runs: [], scenarios: [], urlEnv: null, how: "none", modalities: ["text"],
    resources: { llm: "required", gpu: false, note: "Needs Redis (redis-om)." }, status: "license_verified", next: "Service + negotiation / sales-pitch scenario for Idea.", sharesWith: [],
  },
  {
    id: "agenttorch", name: "AgentTorch", upstream: { url: "https://github.com/AgentTorch/AgentTorch", ref: "main", commit: "a56376f670bab72ad54274add0d4241041948e5c", checked: CHECKED },
    license: { spdx: "AGPL-3.0-or-later", commercialUse: "yes_copyleft_service", notes: "Owner chose 2026-12-05: separate service like the MiroFish engine." },
    products: ["market"], role: "secondary", runs: [], scenarios: [], urlEnv: null, how: "none", modalities: ["text", "geo"],
    resources: { llm: "optional", gpu: false, note: "PyTorch; CPU works for small populations." }, status: "license_verified",
    next: "Service as a Market population engine (same hook as Mesa).", sharesWith: [],
  },
  {
    id: "oasis", name: "OASIS", upstream: { url: "https://github.com/camel-ai/oasis", ref: "main", commit: "a3c544919d1be6b99b0ffd68d7034ba1ba855fb8", checked: CHECKED },
    license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "Already inside the MiroFish engine (camel-oasis 0.2.5)." },
    products: ["reaction"], role: "secondary", runs: [], scenarios: [], urlEnv: null, how: "none", modalities: ["text"],
    resources: { llm: "required", gpu: false, note: "" }, status: "license_verified",
    next: "Service on a current OASIS release (fixes the old pins) as a Reaction network engine. Not independent evidence from the MiroFish engine.", sharesWith: ["mirofish"],
  },
  {
    id: "generative_agents", name: "Generative Agents", upstream: { url: "https://github.com/joonspk-research/generative_agents", ref: "main", commit: "fe05a71d3e4ed7d10bf68aa4eda6dd995ec070f4", checked: CHECKED },
    license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "Unmaintained since 2023-08; written for the 2023 OpenAI client." },
    products: ["ad", "idea"], role: "secondary", runs: [], scenarios: [], urlEnv: null, how: "none", modalities: ["text"],
    resources: { llm: "required", gpu: false, note: "" }, status: "license_verified",
    next: "Port its memory stream + reflection into a service for longitudinal customer journeys (Idea).", sharesWith: [],
  },
  {
    id: "gensim", name: "GenSim", upstream: { url: "https://github.com/TangJiakai/GenSim", ref: "main", commit: "43e6f21efdd01a95c519e9268d3deb93a4ee26b3", checked: CHECKED },
    license: { spdx: "MIT", commercialUse: "no", notes: "README: 'All data and code in this project can only be used for academic purposes.'" },
    products: ["ad", "idea", "reaction", "market"], role: "blocked", runs: [], scenarios: [], urlEnv: null, how: "none", modalities: ["text"],
    resources: { llm: "required", gpu: false, note: "" }, status: "blocked",
    next: "Blocked: academic use only. Alternative: YuLan-OneSim (same lab family, Apache-2.0) or OASIS for large populations. Unblock only with written permission from the authors.", sharesWith: [],
  },
  {
    id: "yulan_onesim", name: "YuLan-OneSim", upstream: { url: "https://github.com/RUC-GSAI/YuLan-OneSim", ref: "main", commit: "9829d722b528b733f8c8317315637071fa23b206", checked: CHECKED },
    license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "" }, products: ["idea", "reaction"], role: "secondary", runs: [], scenarios: [], urlEnv: null, how: "none",
    modalities: ["text"], resources: { llm: "required", gpu: false, note: "" }, status: "license_verified", next: "Service + social-experiment scenario.", sharesWith: [],
  },
  {
    id: "ysocial", name: "Y Social", upstream: { url: "https://github.com/YSocialTwin/YClient", ref: "main (YClient + YServer)", commit: "798e8da4a108efecf54c1de379858a4fa61d8cbd", checked: CHECKED },
    license: { spdx: "GPL-3.0", commercialUse: "yes_copyleft_service", notes: "Owner chose 2026-12-05: separate service. YServer commit 840d956726e7e56354a8a43177562ecf31e3cbd8." },
    products: ["reaction"], role: "secondary", runs: [], scenarios: [], urlEnv: null, how: "none", modalities: ["text"],
    resources: { llm: "required", gpu: false, note: "Client + server pair." }, status: "license_verified", next: "Service as a Reaction network engine.", sharesWith: [],
  },
  {
    id: "simcore", name: "SimCore", upstream: { url: null, ref: null, commit: null, checked: CHECKED },
    license: { spdx: null, commercialUse: "unknown", notes: "No project by this name found (searched 2026-12-05)." },
    products: ["idea", "reaction"], role: "blocked", runs: [], scenarios: [], urlEnv: null, how: "none", modalities: [],
    resources: { llm: "required", gpu: false, note: "" }, status: "discovered",
    next: "Identity unknown: owner asked for a link. Closest public projects: SimWorld (SimWorld-AI/SimWorld).", sharesWith: [],
  },
  {
    id: "gama", name: "GAMA", upstream: { url: "https://github.com/gama-platform/gama", ref: "main", commit: "6a9a3c0427029395cc29162362a71fa5d81141c4", checked: CHECKED },
    license: { spdx: "GPL-3.0", commercialUse: "yes_copyleft_service", notes: "Owner chose 2026-12-05: separate service (Java, headless)." },
    products: ["market"], role: "secondary", runs: [], scenarios: [], urlEnv: null, how: "none", modalities: ["geo"],
    resources: { llm: "none", gpu: false, note: "Java platform; headless server mode; heavy image." }, status: "license_verified",
    next: "Headless service for geographic accessibility models (Market).", sharesWith: [],
  },
  {
    id: "agentscope", name: "AgentScope", upstream: { url: "https://github.com/agentscope-ai/agentscope", ref: "main", commit: "f5a5fb096b4122a00ab524ca80c0efe127d8f5c6", checked: CHECKED },
    license: { spdx: "Apache-2.0", commercialUse: "yes", notes: "Orchestration only: never counted as a behavioural validation engine." },
    products: ["orchestration"], role: "orchestration", runs: [], scenarios: [], urlEnv: null, how: "none", modalities: ["text"],
    resources: { llm: "optional", gpu: false, note: "" }, status: "license_verified",
    next: "Only if the app's own job queue can't run sequential multi-engine workflows; today it can.", sharesWith: [],
  },
];

/** One engine's registry entry by id, or null. */
export const registryEntry = (id: string) => ENGINE_REGISTRY.find((e) => e.id === id) ?? null;

/** Default engine per research model (brief: Ad → TinyTroupe, Idea → Concordia, Reaction → MiroFish, Market → AgentSociety). */
export const DEFAULT_ENGINE: Partial<Record<ModelType, string>> = { ad_test: "tinytroupe", idea_test: "concordia", reaction: "mirofish", market: "agentsociety" };

/** Engines that can run a model today, default first. */
export function enginesFor(modelType: ModelType): EngineEntry[] {
  const list = ENGINE_REGISTRY.filter((e) => e.runs.includes(modelType) && e.role !== "blocked");
  return list.sort((a, b) => (a.id === DEFAULT_ENGINE[modelType] ? -1 : b.id === DEFAULT_ENGINE[modelType] ? 1 : a.id.localeCompare(b.id)));
}

/** The registry as written to ENGINE-REGISTRY.json. */
export function registryJson(): string {
  return JSON.stringify({ generatedFrom: "products/prove/research/engine-registry.ts", checked: CHECKED, defaults: DEFAULT_ENGINE, engines: ENGINE_REGISTRY }, null, 2) + "\n";
}
