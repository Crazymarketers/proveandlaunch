# Platform hierarchy: industry rules (super admin → reseller → company → person)

**Checked on: 2026-12-22.** Re-check after 2027-03-22 (90 days). Report, sources and gap table:
[2026-12-22-brief.md](2026-12-22-brief.md). Applies everywhere; no country rules apply to feature switches themselves.

## Think like

An agency owner who resells the platform under their own name: they decide what their customers see, and never want a
customer to find a button that doesn't work or a feature they didn't sell.

## Must

- **A level passes on only what it has.** Taking something from a reseller takes it from everyone below (Plesk, OWASP).
- **Hidden is not blocked.** Check every path on the server: page, action, API, gateway, webhook, scheduled job. When
  unsure, refuse (OWASP Multi-Tenant Security Cheat Sheet).
- **Switching off stops running work,** not only the screen. Automations that keep sending after an account is paused
  are a known complaint about the market leader.
- **Suspending a level never opens anything below it.**
- **Every way of making an account applies the switches,** sign-up link, API and console alike.
- **Every switch is logged** with who, what, before and after.

## Should

- Switch single features, not only whole menus: whole-tab hiding is the most common complaint.
- One switch must not break an unrelated feature. Say on the switch what else goes with it.
- Never switch off billing, settings or support.
- Keep the data when a feature is off, and bring it back as it was.
- Tell people who can switch it on, without blaming them.
