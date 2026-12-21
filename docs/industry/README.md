# Industry knowledge

What each industry Prove and Launch serves expects: the rules, standards, how practitioners build it, what users
complain about, and how leading products are organised. Written by the `industry-research` skill
(`.claude/skills/industry-research/SKILL.md`), so features are built to the industry's own standard rather than to
Claude's outline knowledge of it.

Each area has a folder (`sms`, `voice`, `sales`, `marketing`, `research`, `agents`, `platform`) with:

- `RULES.md`: the short standing version every session loads through the product's `GUIDELINES.md`. Each rule names
  its country, source and "Checked on" date.
- `YYYY-MM-DD-brief.md`: the full report from each run, with the gap table against what we built.

Gaps go to `docs/findings.md` with the `IND-` prefix. A `RULES.md` older than 90 days is re-checked before new work
in that area. Nothing here is legal advice; open legal questions are listed in each brief.
