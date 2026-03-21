# Client Flow — Stage 1

All flows in Stage 1 are human-operated. The nurse is the actor for every clinic-side step.

---

## 1. Patient Journey: First Contact to Appointment

```
Patient sends message on Zalo OA
        |
        v
Nurse receives message
        |
        v
Is this a new patient?
   Yes --> Ask for: name, phone, preferred date/time
   No  --> Confirm identity, ask for preferred date/time
        |
        v
Check appointment log for availability
        |
        v
Slot available?
   Yes --> Send confirmation message (use template: Appointment Confirmed)
   No  --> Offer next available slot(s)
        |
        v
Patient confirms slot
        |
        v
Nurse logs appointment in NocoDB / shared sheet
        |
        v
Send intake reminder if needed (first visit): bring ID, arrive 10 min early
```

---

## 2. Nurse Workflow for Manual Replies

Working hours: nurse checks Zalo OA at defined intervals (e.g. on open, after lunch, before close).

Steps per message:
1. Read the full message before replying
2. Identify message type: booking / question / reschedule / cancel / medical / other
3. Select the appropriate template from `chat-templates.md`
4. Adapt the template to the patient's name and situation
5. Send reply
6. If booking confirmed: log in appointment sheet immediately
7. If medical question: do not answer — reply with handoff template, flag for doctor

---

## 3. Appointment Confirmation Flow

```
Nurse confirms slot with patient
        |
        v
Log in appointment sheet:
  - Patient name
  - Phone number
  - Date and time
  - Visit type (new / follow-up)
  - Zalo contact or fallback form
  - Notes (optional)
        |
        v
Send Appointment Confirmed message (template)
        |
        v
Set reminder in nurse's calendar for day before
```

---

## 4. Reschedule Flow

```
Patient requests reschedule via Zalo
        |
        v
Nurse finds original appointment in log
        |
        v
Ask for new preferred date/time
        |
        v
Check availability
        |
        v
New slot confirmed?
   Yes --> Update appointment log, send Reschedule Confirmed message (template)
   No  --> Offer alternatives, repeat
        |
        v
Mark old slot as rescheduled in log
```

---

## 5. Cancellation Flow

```
Patient cancels via Zalo
        |
        v
Nurse finds appointment in log
        |
        v
Mark as cancelled in log (do not delete — keep for records)
        |
        v
Send acknowledgement message (template)
        |
        v
If same-day: note in log for doctor awareness
```

---

## 6. Reminder Flow

```
Each evening (or morning of prior day):
Nurse checks tomorrow's appointment list
        |
        v
For each confirmed appointment:
  Send reminder message via Zalo (template: Appointment Reminder)
        |
        v
Patient does not respond?
  --> No action required for Stage 1; nurse notes it
Patient confirms?
  --> No action needed
Patient cancels?
  --> Follow cancellation flow
Patient sends symptoms or medical question?
  --> Do NOT answer; use Human Handoff template; flag for doctor
```

---

## 7. Fallback Path: Non-Zalo Patients

```
Patient does not use Zalo
        |
        v
Direct them to fallback booking form (Google Form link)
        |
        v
Nurse receives form submission (email notification or sheet)
        |
        v
Nurse contacts patient by phone to confirm
        |
        v
If confirmed: log in appointment sheet same as Zalo bookings
        |
        v
Reminder sent by phone call or SMS (Stage 1 — manual)
```

---

## Appointment Log Fields (Minimum)

| Field | Required |
|-------|----------|
| Patient name | Yes |
| Phone number | Yes |
| Appointment date | Yes |
| Appointment time | Yes |
| Visit type (new/follow-up) | Yes |
| Channel (Zalo / form / walk-in) | Yes |
| Status (confirmed / rescheduled / cancelled / completed) | Yes |
| Notes | Optional |

---

## Edge Cases to Handle Manually in Stage 1

- Doctor unavailable (unexpected): nurse contacts all affected patients directly
- Double booking: nurse resolves manually, offers next slot to later booking
- Patient arrives without appointment: nurse assesses walk-in availability
- Emergency: nurse follows clinic emergency protocol — no Zalo action required
- Patient replies with symptoms or concern: escalate to doctor before any reply
