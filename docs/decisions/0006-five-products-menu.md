# 0006: Five products, the same from super admin to user

Date: 2026-12-22. Status: accepted (owner, 22 Dec 2026, from pictures shown before building). Replaces the grouping of 0005.

## Context
0005 gave each area its own section (Sales, Marketing, Research, Messaging, AI agents), and the console used other
words. The owner wants everyone, from super admin to user, to see the same products with what each can do under it, and
to see what is coming.

## Decision
- Five products, in this order: **Prove** (research), **Launch** (sales and marketing), **Run** (AI agents),
  **Messaging** (SMS, voice SMS, email) and **Voice** (call center). The plain word sits under each name.
- Under them, the shared part: "Your business" in the app, "Shared platform" in the console.
- A long product folds into groups (Launch: Prospects, Sales, Automation, Marketing, Sales team). Only the group you are
  in is open. Folds are links, like the headings.
- What isn't built is listed and marked **Soon**, without a link: the named agents, the call center and some console
  pages. Only owners and staff without a limited role see it. In code it is a separate `soon` list, not a label.
- Every entry has a `key` ("launch.pipeline") that never changes, whatever the label or address. Switching parts of a
  product on or off per level uses these keys.
- In a branded (white-label) app the plain words are the names, because Prove, Launch and Run are our brand.
- No page address, permission or table changes.

## Marketing and the product switches
The marketing pages come with the Prove switch (`platform/identity/entitlements.ts`), not Launch. The menu doesn't change
what a business bought: with Prove but not Launch, marketing is a fold under Prove; with Launch but not Prove, Launch
holds sales only. Moving marketing to the Launch switch is a pricing decision for the owner.

## Consequences
When something marked Soon is built, move it from `soon` to `items` under the same key. The agent names repeat the seed
of `agents.names` (migration 0069); once a super admin can edit them on screen, read them from there.
