# Launch Checklist — Stage 1

Use this checklist before going live with Stage 1. Each section must be fully checked before the next section begins.

---

## 1. Stage 1 Content Review

- [ ] `docs/faq.md` — all `[TODO]` placeholders filled with real clinic info
- [ ] `docs/chat-templates.md` — all `[Address]`, `[Hours]`, `[Phone]` placeholders replaced
- [ ] `docs/client-flow.md` — reviewed by nurse and confirmed accurate
- [ ] `docs/intake-form-fields.md` — reviewed and agreed with clinic
- [ ] `docs/stage1-scope.md` — reviewed and signed off

---

## 2. Zalo OA Setup

- [ ] Zalo OA account created and verified for the clinic
- [ ] Clinic name, address, hours, and contact info set in OA profile
- [ ] OA profile photo and cover image uploaded
- [ ] Welcome / greeting auto-message configured (or nurse notified to reply manually)
- [ ] After-hours message configured if possible
- [ ] Nurse has login access to OA admin panel
- [ ] Nurse has tested sending and receiving a message

---

## 3. Fallback Form Setup

- [ ] Google Form created with fields from `intake-form-fields.md`
- [ ] Form tested end-to-end (submit → nurse receives notification)
- [ ] Form link added to `docs/faq.md`
- [ ] Form link ready to share via Zalo or phone if patient cannot use Zalo

---

## 4. Appointment Log Setup

- [ ] NocoDB table (or Google Sheet) created with fields from `client-flow.md`
- [ ] Nurse has access to the log
- [ ] Nurse has tested adding, editing, and updating a row
- [ ] Log is accessible from clinic computer and mobile

---

## 5. Nurse Readiness

- [ ] Nurse has read `client-flow.md` end-to-end
- [ ] Nurse has read `chat-templates.md` and practiced with at least one test message
- [ ] Nurse knows which template to use for each common scenario
- [ ] Nurse knows what NOT to answer (medical questions → handoff template)
- [ ] Nurse knows escalation path: who to call if unsure
- [ ] Nurse knows how to log a booking in the appointment sheet
- [ ] Nurse knows how to mark a booking as cancelled or rescheduled

---

## 6. Basic Testing Checklist

- [ ] New patient books via Zalo → nurse confirms → log updated → reminder sent → test complete
- [ ] Patient reschedules via Zalo → nurse confirms → log updated → test complete
- [ ] Patient cancels via Zalo → nurse acknowledges → log updated → test complete
- [ ] Patient submits fallback form → nurse receives it → nurse calls to confirm → log updated → test complete
- [ ] Patient asks medical question → nurse uses handoff template → does not answer medically → test complete
- [ ] Patient messages outside hours → correct response sent (auto or next-morning) → test complete

---

## 7. Client Handoff Checklist

- [ ] Developer has handed off Zalo OA admin access to clinic manager
- [ ] Developer has handed off appointment log access to nurse
- [ ] Developer has handed off fallback form admin access
- [ ] Clinic has a contact method to reach developer for support (not patient-facing)
- [ ] A support window has been agreed (e.g. developer available for questions Mon–Fri for 2 weeks post-launch)
- [ ] This repo (or printed docs) has been shared with the clinic

---

## 8. Weekend / Bug Support Note

Stage 1 is manual. If something breaks:

| Issue | Who handles it |
|-------|----------------|
| Nurse cannot log into Zalo OA | Developer or clinic manager to reset access |
| Appointment log inaccessible | Use a temporary paper log; developer restores access next business day |
| Fallback form not delivering submissions | Check form notification email; temporary fallback is phone bookings |
| Patient cannot reach clinic on Zalo | Nurse posts status update on OA if possible; phone bookings as backup |

**No on-call obligation in Stage 1.** Manual fallback is always available (phone). Document any bug for Phase 2 fix.
