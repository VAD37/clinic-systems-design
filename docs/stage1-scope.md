# Stage 1 Scope

## Goal

Establish a working, human-operated patient intake and appointment flow using Zalo OA. Document the full workflow so nurses can operate it consistently without a developer present.

---

## What Stage 1 Includes

- Patient contact via Zalo OA (primary channel)
- Fallback intake form for patients who do not use Zalo
- Nurse-managed manual reply workflow using standard message templates
- Appointment booking via nurse confirmation (no automated booking engine)
- Manual appointment log (NocoDB table or shared spreadsheet)
- Manual reminder messages sent by nurse 1 day before appointment
- Standard message templates for all common scenarios
- Basic FAQ document for clinic information

---

## What Stage 1 Does NOT Include

- Automated appointment booking
- Automated reminder sending (cron jobs)
- Database backend or API server
- Zalo OA appointment extension API integration
- Patient record storage in a managed database
- Any AI-generated replies to patients
- Medicine or prescription reminder system
- Integration with third-party clinic software
- Mobile or web app for patients
- Any form of crawling or scraping of external tools

---

## Success Criteria for MVP

Stage 1 is complete when:

1. A patient can reach the clinic on Zalo and receive a consistent, friendly reply within the nurse's working hours
2. A nurse can book, confirm, reschedule, and cancel appointments using only the templates and flow map in this repo
3. All appointment records are tracked in one place the nurse controls
4. A patient without Zalo has a clear fallback path to book
5. Reminders are sent reliably (manually) before each appointment
6. The nurse does not need to improvise replies — templates cover all common cases
7. A developer can hand off Stage 1 to the clinic with only this documentation

---

## Known Risks

| Risk | Severity | Mitigation |
|------|----------|------------|
| Zalo appointment extension has no public export API | High | Use manual log; do not depend on Zalo data sync |
| Patient identity matching (Zalo ID vs. name/phone) | High | Nurse confirms identity manually during booking |
| Third-party medicine app has no API — crawling is fragile | High | Exclude from Stage 1 entirely |
| Scheduling edge cases (off-days, double booking, emergency) | Medium | Define business rules explicitly in flow doc |
| Reminder ownership unclear if patient replies with symptoms | Medium | Nurse owns all patient replies; no auto-escalation |
| Home-hosted server (RPi4) is fragile for real ops | Medium | Use only for internal demo; move to VPS in Phase 2 |
| Privacy and audit trail not yet designed | Low now, High later | Flag for Phase 2 design |

---

## What Comes Next (Phase 2 Preview)

- Cloud VPS (Hetzner or Linode)
- PostgreSQL database
- NocoDB admin view with proper access controls
- Cron-based reminder jobs
- Structured intake form with DB write
- Audit log for all nurse actions
