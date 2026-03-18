# AGENTS.md

This file describes the purpose of this project, the current role of any AI agents involved, and the rules that govern their behavior.

---

## Project Purpose

This project builds a backend system for a small clinic. The clinic receives patients via Zalo, phone, or walk-in. The goal is to:

1. Reduce manual coordination burden on clinic nurses
2. Give patients a reliable, friendly channel to book and manage appointments
3. Keep patient data organized and accessible to clinic staff
4. Introduce automation carefully, only when the human workflow is proven stable

---

## What We Are Building in Stage 1

Stage 1 is documentation and planning only. No production code runs yet.

The deliverables for Stage 1 are:

- Scope definition
- FAQ content for the clinic
- Patient flow maps
- Message templates for nurse use
- Intake form field list
- Launch checklist

---

## Current Agent Role

In Stage 1, AI (Claude) is used for:

- Writing and structuring documentation
- Drafting message templates
- Reviewing flow designs and pointing out edge cases
- Identifying risks before build begins

AI does **not** in Stage 1:

- Access any patient data
- Send any messages to patients
- Write production application code
- Make decisions about appointments

---

## Future Direction

**Phase 2** — AI may assist with:
- Summarizing appointment logs
- Flagging incomplete intake records
- Generating daily nurse briefings from structured data

**Phase 3** — AI may assist with:
- Answering common FAQ questions via Zalo OA auto-reply
- Drafting reminder messages for nurse review
- Searching appointment history

AI will **not** in any phase:
- Provide medical advice or triage decisions
- Directly modify patient records without a human review step
- Operate as the primary operator of any admin database

---

## Constraints and Non-Goals

- No medical advice automation at any phase
- No fully autonomous booking without nurse confirmation in Phase 2
- No direct DB write access from AI in Phase 2
- Crawling third-party apps is not a reliable data source for core clinic workflow
- Home-hosted RPi4 is acceptable for internal demo only, not for real patient-facing reminders

---

## Tone

All communications and templates produced by or for this system must be:

- **Care-focused** — the patient's comfort and clarity come first
- **Human-first** — the nurse is always in the loop
- **Calm and clear** — no jargon, no pressure, no urgency language unless medically warranted
- **Honest** — if a question requires a doctor, say so; never guess

---

## Safety Rule: No Medical Advice Automation in Stage 1

No automated message, template, or flow in Stage 1 may:

- Suggest a diagnosis
- Recommend a treatment or medication
- Interpret symptoms
- Replace the judgment of a trained clinician

If a patient message contains symptoms or medical questions, the nurse handles it directly and personally.
