# Data anonymization policy

**This repo is public. NEVER commit real patient, operator, or infrastructure-identifying data.**

Real data has been scrubbed from the working tree *and* git history. This page is the
contract for keeping it that way. Read it before adding fixtures, seed data, tests, or
ops docs.

## Canonical fake identity — reuse the SAME values everywhere

Do not invent per-file variants. Every fixture/seed/test/doc uses these:

| Kind | Canonical value |
|---|---|
| Person phone (patient/operator) | `0900000000`  (E.164 `+84900000000`) |
| Patient name | `Nguyễn Văn An` |
| Doctor name | `Bs. Nguyễn Văn B` |
| Operator email | `you@example.com` |
| Patient / prescription / bill codes | synthetic only: `BN9900…` / `DT9900…` / `HD9900…` / `XN9900…` — never a real vietmis code |
| Clinic portal (vietmis tenant) | `clinic.vietmis.vn`  (the bare vendor `vietmis.vn` is public — keep it) |

Tests that specifically exercise **phone dedup / coalesce / normalization** need ≥2
*distinct* numbers — use `0900000000` and `0900000001` (never a real number).

## Infrastructure — never name the real host

The production server is referenced generically as **the remote server**, reached through
a **local SSH config alias** you keep privately in `~/.ssh/config`:

```
ssh clinic-0
```

Never commit: real hostnames, home/ISP details, hardware specs, LAN/egress IPs, cloud
instance names, or `~/.ssh/config` host entries. Docs and scripts say `clinic-0` and
`/home/deploy/...`; your machine maps `clinic-0` to the real target.

## PRIVATE — must never appear in any commit

- Real patient names, phones, patient/prescription/bill codes, diagnoses tied to a name
- Real doctor / staff personal names
- Operator personal name, email, phone, home paths (`/home/<you>`), OS username
- Production hostnames, SSH aliases, LAN/egress IPs, cloud instance names, hardware specs
- Real Zalo user IDs (uids)
- Secret **values** (even SOPS-encrypted secret files — deliver those to the server out of band)
- SOPS/age recipient labels that map a key to a real person or host

## PUBLIC-OK — the clinic's own published business info

The clinic is a real, operating business; its published contact details are already public
and may stay in the repo:

- Clinic name, address (`907/9 Trần Hưng Đạo …`), hotline `0968945045`
- Public Zalo Official Account id / booking URLs

## When capturing real site data for a new fixture

Sanitize **before** committing: replace every name / phone / code with the canonical fake
identity above. Raw scrapes (`docs/agents/*`) and runtime logs (`backend/logs/`) stay
gitignored or must be scrubbed first.

## If you accidentally commit real data

Scrubbing the working tree is not enough — it stays in history. Purge with
`git filter-repo --replace-text` (string swaps) or `--invert-paths` (whole files), then
force-push a fresh history, and **rotate any exposed secret** (it must be treated as
compromised the moment it was pushed).
