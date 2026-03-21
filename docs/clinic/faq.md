# Clinic FAQ

This document collects all common patient questions and clinic information. It is the content source for Zalo OA auto-replies (Phase 3) and nurse reference in Stage 1.

---

## Clinic Basic Information

| Field                 | Value                                                     |
| --------------------- | --------------------------------------------------------- |
| Clinic name           | Phòng Khám Cơ Xương Khớp (Musculoskeletal & Spine Clinic) |
| Address               | 907/9 Trần Hưng Đạo, Phường 1, Quận 5, TP.HCM             |
| Google Maps link      | https://maps.app.goo.gl/9VG1WsJjKuugpnwf8                 |
| Primary phone/Hotline | 0968945045                                                |
| Facebook Group        | https://www.facebook.com/share/p/1DGnRuV6vH/              |
| Zalo OA               | https://zalo.me/0968945045                                |
| Zalo Booking URL      | https://zalo.me/s/2201321192298415212/?oa_id=1341741548753187671 |

> **Sync note:** If the booking URL changes, update it here, on the clinic website, and in the Zalo OA auto-response template.

---

## Hours and Availability

| Day       | Hours       |
| --------- | ----------- |
| Monday    | 16:30-19:30 |
| Tuesday   | 16:30-19:30 |
| Wednesday | 16:30-19:30 |
| Thursday  | 16:30-19:30 |
| Friday    | 16:30-19:30 |
| Saturday  | 1PM-3PM  |
| Sunday    | Closed      |

Public holidays: Closed (nurse will post advance notice on Zalo OA)

---

## Appointment Rules

> **[TODO]** Confirm appointment policies with clinic.

- Appointments are booked via Zalo OA message or the fallback form
- Walk-in patients are accepted subject to availability
- Each appointment slot is [X] minutes
- Please arrive [10–15] minutes before your scheduled time
- Bring your ID and any previous medical records if available
- Children under [age] must be accompanied by a guardian

---

## Cancellation and Reschedule Policy

> **[TODO]** Confirm cancellation rules.

- To cancel or reschedule, message the clinic on Zalo at least [X hours/1 day] in advance
- Same-day cancellations should be reported as early as possible
- No penalty for cancellation in Stage 1 — this may change in Phase 2
- Rescheduling is subject to slot availability; the nurse will confirm the new time

---

## Reminders

- The clinic will send a reminder message via Zalo the day before your appointment
- If you do not receive a reminder and your appointment is tomorrow, please message us to confirm
- Reminder timing: [e.g. around 8:00–9:00 AM the day before]

---

## Common Patient Questions

**Q: How do I book an appointment?**
Message the clinic on Zalo OA with your name, phone number, and preferred date and time. The nurse will confirm availability.

**Q: Can I book for a family member?**
Yes. Please provide the patient's name, date of birth, and contact number when booking.

**Q: I don't use Zalo. How do I book?**
Use the fallback booking form at [form link — TODO]. A nurse will contact you to confirm.

**Q: How long is the wait for an appointment?**
It depends on availability. Message us and we will tell you the nearest open slot.

**Q: Can I get a same-day appointment?**
Sometimes. Message the clinic in the morning and we will let you know.

**Q: What should I bring?**
Your ID and any previous test results or prescriptions if relevant to your visit.

**Q: Do you accept [insurance type]?**

> **[TODO]** Confirm insurance acceptance with clinic.

**Q: What conditions does the clinic treat?**

> **[TODO]** Fill in with clinic's specialty areas. Note: this FAQ does not provide medical advice.

**Q: Can I ask a medical question here?**
For medical questions, please book an appointment with the doctor. We cannot provide diagnoses or treatment advice via message.

**Q: What if I have an emergency?**
For emergencies, please call [emergency number] or go to the nearest emergency room. Do not wait for a Zalo reply.

---

## System Administration

| Field | Value |
|-------|-------|
| NocoDB URL | https://nocodb.\<DOMAIN\> |
| Admin account | you@example.com (Google login) |
| Admin role | Super Admin (first Google sign-in) |
| Traefik dashboard | SSH tunnel: `ssh -L 8080:localhost:8080 pi@<rpi-ip>` → http://localhost:8080/dashboard/ |

---

## Notes for Nurse

- This FAQ is a reference document. Do not paste raw FAQ answers — adapt the tone to the specific patient.
- If a patient asks a question not covered here, escalate to the doctor or clinic manager before replying.
- Medical questions must never be answered via chat. Route them to the doctor.
