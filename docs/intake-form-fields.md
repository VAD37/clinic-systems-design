# Intake Form Fields — Stage 1

This document defines the fields for the patient intake form used as a fallback for non-Zalo patients, and as a reference for what information the nurse should collect during a Zalo booking.

**Design principle:** Keep the form minimal. Collect only what is needed to confirm and prepare for the appointment.

---

## Required Fields

| Field | Type | Notes |
|-------|------|-------|
| Full name | Text | As on ID |
| Date of birth | Date | For identity verification |
| Phone number | Phone | Primary contact number |
| Preferred appointment date | Date | First choice |
| Preferred appointment time | Select or text | Morning / Afternoon / Specific time if available |
| Visit type | Select | New patient / Follow-up |

---

## Optional Fields

| Field | Type | Notes |
|-------|------|-------|
| Second preferred date | Date | In case first choice is unavailable |
| Contact preference | Select | Zalo / Phone call / SMS |
| How did you hear about us | Select | Zalo / Referral / Search / Other |
| Short note / reason for visit | Text (short) | Max 200 characters. Not medical advice — for scheduling context only (e.g. "follow-up from last visit", "check-up") |

---

## Fields Explicitly Excluded from MVP

The following are excluded to keep the form lightweight in Stage 1. They may be added in Phase 2 when database storage is in place.

- Health insurance number
- Allergy or medication history
- Doctor preference
- Full address
- Emergency contact

---

## Contact Preference Field — Options

- Zalo (default)
- Phone call
- SMS

Purpose: allows nurse to know how to send the reminder and follow up.

---

## Appointment Preference Field — Options

- Morning (before 12:00)
- Afternoon (13:00–17:00)
- Specific time (free text)

---

## Notes Field Guidance

The notes field is optional and short (max 200 characters). It is for scheduling context only — for example:

- "Follow-up from last month's visit"
- "First visit, general check-up"
- "Bringing my child for a check-up"

It is **not** for:
- Describing symptoms in detail
- Asking medical questions
- Requesting prescriptions

The nurse should inform patients of this limit if they over-share in the notes.

---

## Zalo Booking — Minimum Info Nurse Must Collect

When a patient books via Zalo chat instead of the form, the nurse must confirm at minimum:

1. Full name
2. Phone number
3. Preferred date and time
4. Visit type (new / follow-up)

The nurse logs this directly in the appointment sheet — no form submission required.

---

## Form Platform (Stage 1)

- **Google Form** — simplest option for Stage 1
- Responses go to a linked Google Sheet
- Nurse checks the sheet daily or on form submission email notification
- No automation in Stage 1 — nurse calls or messages to confirm each submission
