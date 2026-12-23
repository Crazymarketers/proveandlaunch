# marketing

The Marketing department (marketing lead and marketing member roles): approvals for anything that leaves marketing,
the monthly research budget, notifications and summarised sales insight.

## Public surface (`index.ts`)

- Screen functions (take an `Actor`): `submit`, `decide`, `withdraw`, inbox and history, `notifications`,
  `markNotificationsRead`, `budget`, `setBudget`.
- In-transaction functions for other modules: `submitForApproval`, `isApproved`, `checkRunBudget`,
  `recordResearchSpend`, `onApproved`, `registerApprovalSource`.

`repo.ts` holds all SQL for the schema.

## Tables (`marketing` schema)

`approvals`, `approval_events`, `notifications`, `budgets`, `spend`.

## Events

Publishes `marketing.approval_submitted`, `marketing.approval_decided`, `marketing.budget_set`.
Consumes `ad.draft_created` (`marketing.ad-drafts`) to put ad copy in the approvals inbox.

## Rules

- Members submit; leads (and the owner) decide. Nobody decides their own submission.
- Only the owner sets the budget. A run over budget needs an `over_budget_run` approval.

Tests: `products/launch/tests/marketing/`.
