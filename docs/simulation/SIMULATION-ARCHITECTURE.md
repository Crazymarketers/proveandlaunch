# Simulation architecture

```
Business (Ad / Idea / Reaction / Market screens, unchanged)
  └─ research module (products/prove/research): experiment → evidence → personas → owner approval → estimate → run
       └─ background job (research.jobs) → engineFor(modelType) → one adapter (never all engines at once)
            ├─ routeFor: RESEARCH_ENGINE_<MODEL> (configured secondary) → default engine → demo engine
            └─ httpEngine / custom adapters ── HTTPS + bearer token + X-Tenant-Id ──┐
                                                                                    ▼
Engine services (engines/<engine>/service, one container each, 127.0.0.1 or private network)
  ├─ shared kit engine_service: runs in child processes, per-run temp dir, limits, metering gateway (token budget)
  ├─ engine_service.research: the shared protocols (Reaction, Market) and result assembly
  └─ engine-specific part: graph stage (MiroFish), agents (AgentSociety), agent-based model (Mesa), scenarios
       (Concordia idea_test, TinyTroupe ad_test)
```

## Principles

- **The app never imports engine code** (tests/architecture/engines-boundary.test.ts). Copyleft engines (MiroFish
  engine AGPL, AgentTorch AGPL, Y Social GPL, GAMA GPL) run only as separate services.
- **One protocol per product, many engines.** Reaction and Market protocols live in the shared kit: participants
  judge alone first, then discuss, then a critic challenges, then interviews, then synthesis. An engine supplies
  only what it is good at (Reaction: situation graph + network; Market: population dynamics). Results from different
  engines are therefore comparable on common measures.
- **Engines are outside the trust boundary.** The app validates every answer (ResearchResultSchema), checks the
  transcript against the protocol, drops engine-supplied links, and traces citations to evidence it gathered.
- **Tenant isolation:** each run belongs to one business; every call after create carries X-Tenant-Id; a mismatch
  answers 404. Research tables have tenant_id + RLS (migrations 0033+).
- **Cost control:** the business accepts an estimate; the engine's metering gateway refuses calls past that token
  budget; the run ends `stopped`.
- **Engine names** are internal (registry, console, logs). Businesses see Ad, Idea, Reaction, Market.

## Registry and routing

`products/prove/research/engine-registry.ts` holds all 16 brief engines (source, commit, licence, products, role, status,
next step). Defaults: Ad → TinyTroupe, Idea → Concordia, Reaction → MiroFish engine, Market → AgentSociety 2.
A secondary engine is used only when the super admin sets `RESEARCH_ENGINE_<MODEL>`, the registry says it runs that
model, an adapter exists and its service is configured. Reaction always also needs `RESEARCH_REACTION_LIVE=true`.

## Where each product's engines fit

| Product | Default | Secondary (status) | Engine's part |
|---|---|---|---|
| Ad | TinyTroupe | SocioVerse grounding, Generative Agents (planned) | Personas view each ad alone, then compare and discuss |
| Idea | Concordia | SOTOPIA, Generative Agents, YuLan-OneSim (planned) | Entities with memory answer choice/price/feature questions; buying-group meeting |
| Reaction | MiroFish engine | OASIS, Y Social, YuLan-OneSim (planned) | Knowledge graph of the situation (graph concepts, never participants) + diffusion network |
| Market | AgentSociety 2 | Mesa (integrated), AgentTorch, GAMA (planned) | Population dynamics: LLM agents per quarter (AgentSociety) or seeded ABM (Mesa) |
