# 0005: One menu, with a section for each product

Date: 2026-12-22. Status: accepted; the grouping is replaced by 0006 (owner, 22 Dec 2026: "marketing should have its own, sales should have its own menu, SMS
should have its own menu, or messaging should have its own menu, which is part of SMS, voice SMS").

## Context
The business app had four separate menus (owner, sales, marketing, SMS). An owner moving from sales to SMS had to go
back to the dashboard first. The owner's menu mixed products with settings in one flat list of 14, SMS had up to 18
links in a row, and the super admin console had 16 loose links plus 22 SMS tabs in one strip.

## Decision
- One menu on every screen. Each product is a section with its own pages: Sales, Marketing, Research, Messaging, AI
  agents, then Business (team, billing, settings, activity). Only the open product lists its pages.
- **Messaging** is the menu's name for the `/sms` area, since it holds SMS, voice SMS, email newsletters and USSD. The
  product switch and the owner's per-person service keep their names.
- **Research** is its own section, apart from Marketing, although both live under `/marketing`.
- Someone with a single product sees that product's pages as the whole menu, as before.
- The console has seven areas with the same words. Its 22 messaging tabs are five groups; a page shows its group's tabs.
- A staff role now sees only the console areas it can open. Before, it saw them all and some refused.
- No page address, permission or table changes. The menu is worked out on the server from `can()`; pages still check.

## Alternatives
- **A product switcher at the top that swaps the menu.** Shorter menus, but the other products are hidden behind a click
  and the counts of waiting work with them.
- **Only grouping the existing four menus.** Less change, but an owner still can't get from one product to another.

## Consequences
A new product (the call center) is one more section in `components/menu/business-menu.ts`. `tests/menu/menu.test.ts`
fails if a console page can't be reached or a link leads somewhere the person would be refused.
