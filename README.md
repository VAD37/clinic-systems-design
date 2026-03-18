# Clinic Backend

A phased backend system for a small clinic — starting human-first, evolving toward structured data and AI assistance.

## Project Goal

Build a reliable, low-risk operations backbone for a small clinic. Patients can reach the clinic, book appointments, and receive reminders. Nurses manage workflow manually in Stage 1. Automation is introduced only after the human workflow is stable.

## Phases

| Phase | Focus | Status |
|-------|-------|--------|
| 1 | Human-first intake and comms via Zalo | Planning |
| 2 | Backend data layer — Postgres, NocoDB, cron reminders | Not started |
| 3 | AI assistant layer — suggestions, summaries, search | Not started |

## Stage 1 Summary

- Patients contact the clinic via Zalo OA
- Nurses reply manually using standard message templates
- Appointment data is logged manually in a simple view (NocoDB or sheet)
- Reminders are sent manually by the nurse
- Non-Zalo patients use a fallback form (Google Form or equivalent)
- No automated medical responses in Stage 1

## Repo Structure

```
/
├─ README.md
├─ AGENTS.md
├─ docs/
│  ├─ stage1-scope.md
│  ├─ faq.md
│  ├─ client-flow.md
│  ├─ chat-templates.md
│  ├─ intake-form-fields.md
│  └─ launch-checklist.md
```

## Key Decisions

- **Zalo OA** is the primary patient communication channel
- **Human review** is required for all appointment actions in Stage 1
- **No AI automation** of patient records or medical context until Phase 3
- **Crawling third-party apps** is marked as high-risk and avoided for critical paths
- **Cloud VPS** target for Phase 2 (Hetzner or Linode, ~$10–35/month)

## Risk Register

See [docs/stage1-scope.md](docs/stage1-scope.md) for full scope and known risks.
