# Product guidelines

Prove and Launch has four products. Each has its own folder here with a `GUIDELINES.md`: what the product does, its
rules, the checks every change must pass, and a History table of what was built, when and why.

| Folder | Product |
| --- | --- |
| [`shared-rules.md`](shared-rules.md) | Rules for every product: design, security, billing, module boundaries, code documentation, checks |
| [`prove/`](prove/GUIDELINES.md) | Prove: research experiments and the research models |
| [`launch/`](launch/GUIDELINES.md) | Launch: sales (prospects, calls, texts, numbers, recordings, sequences, automation, AI assistant) |
| [`marketing/`](marketing/GUIDELINES.md) | Marketing: the Marketing department today; SMS and email campaigns next |
| [`run/`](run/GUIDELINES.md) | Run: AI agents |
| [`ai-layer/`](ai-layer/GUIDELINES.md) | The AI layer every product uses (shared, like billing). Map: [`docs/ai-layer-map.md`](../ai-layer-map.md) |

## How Claude picks these up

Claude Code reads `CLAUDE.md` files automatically: the root one at the start of every session, and a folder's own
`CLAUDE.md` when it works on files in that folder. The root `CLAUDE.md` imports `shared-rules.md`. Each product's code
folders have a short `CLAUDE.md` that imports that product's `GUIDELINES.md`:

| Product | Folders with a `CLAUDE.md` |
| --- | --- |
| Prove | `products/prove/research`, `products/prove/learning`, `products/prove/disclaimer`, `engines`, `app/app/research`, `app/console/research`, `components/research`, `components/learning` |
| Launch | `products/launch/sales`, `platform/ai`, `platform/payments`, `app/sales`, `app/app/sales`, `components/sales` |
| Marketing | `products/launch/marketing`, `products/launch/ads`, `app/marketing`, `components/marketing` |
| Run | `products/run/agents`, `products/run/hiring`, `services/agents-orchestrator`, `app/app/agents`, `app/app/approvals`, `app/app/results`, `app/app/specialist`, `app/app/today` |
| AI layer (added to the product's own file) | `platform/ai`, `products/run/agents`, `products/prove/research`, `engines`, `services/agents-orchestrator` |

A new folder that belongs to a product gets the same two-line `CLAUDE.md`. People can read the same files directly.

## Keeping them current

Every change that adds or changes a feature adds a line to its product's History table in the same pull request:
date, what, why, PR number.
