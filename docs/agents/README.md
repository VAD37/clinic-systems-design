# docs/agents/

This folder is for AI agents to read and write.

## Contents

| Path | Purpose |
|------|---------|
| `vietmis-site-findings.md` | Written by the Playwright scout — site structure, views, columns, crawl strategy |
| `screenshots/YYYY-MM-DD/` | Screenshots taken by the scout during exploration |

## How agents use this folder

- **Scout** (`npm run crawler -- --action=scout`) writes `vietmis-site-findings.md` and drops screenshots here.
- **Crawler spec** (future) will reference findings to define exact selectors and data structures.
- **Plans** for each sub-project are stored in `~/.claude/plans/` (not committed). Significant decisions are summarized here.

## What NOT to put here

- Clinic operational info → goes in `docs/clinic/`
- Developer guides → goes in `docs/dev/`
- Code → goes in `backend/src/`
