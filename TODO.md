# TODO

Open items for future agents. Keep this list short; close items by deleting them or moving the context into `docs/`.

Read order before touching anything here: `CLAUDE.md` → `AGENTS.md` → `docs/operations/troubleshooting.md`.

---

## Zalo Graph API is geo-blocked from production (accepted, not actively fixed)

**State:** the prod host's egress IP (the home server — Raspberry Pi 5, alias `clinic-0`; formerly the now-retired GCP VM) is outside Vietnam, so `graph.zalo.me/v2.0/me` and `graph.zalo.me/v2.0/me/info` return `error=-501` ("Personal information is limited due to IP address not inside Vietnam"). This blocks resolving the patient's phone number from the Zalo access token in the mini app.

**What still works:** OA send, ZNS template send, and OAuth token refresh — those endpoints are *not* geo-locked. Outbound notifications and bookings continue to function.

**Current accepted workaround:** users type their name and phone manually in the mini app form. `/api/v1/appointments` runs in soft-auth mode (`softZaloIdentify`, not `requireZaloAuth`) so bookings land regardless of whether Graph verification succeeds. Rows get `zalo_user_id` like `unverified:<hash>` or `anon:<uuid>` — these are expected, not corruption.

**No fix planned right now.** Possible future routes (do not implement without operator sign-off):
- Vietnam-egress proxy / VPN / relay for Graph calls only.
- Move `backend-api` (or just the Graph-calling subset) to a Vietnam-region host.
- Swap to a Zalo product that does not require Graph identity resolution.

**Don't:**
- Restore `requireZaloAuth` on `/api/v1/appointments` — the relaxation was deliberate (operator decision, 2026-05-08).
- Debug -501 as a token, app-secret, or `appsecret_proof` problem. It is the IP. Full signature is in `docs/operations/troubleshooting.md` § "Zalo Graph API returns -501".
- Treat `unverified:` / `anon:` rows in `miniapp_appointments` as a bug.

**If/when this gets fixed:**
1. Swap `softZaloIdentify` back to `requireZaloAuth` on `/appointments` in `backend/src/index-api.ts`.
2. Flip the mini app's `submitAppointment` (`miniapp/src/utils/api.ts`) to throw on `!backendOk` so backend failures stop being masked by sheet success — see the "partial-success masking" entry in troubleshooting.md.
3. Decide whether to backfill phone numbers for existing `unverified:` / `anon:` rows or leave them as historical.

---
