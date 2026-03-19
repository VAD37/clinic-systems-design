---
name: Auth and reverse proxy infrastructure
description: Traefik + oauth2-proxy design decisions and configuration for the clinic backend
type: project
---

Traefik v3 is the reverse proxy. oauth2-proxy (quay.io/oauth2-proxy/oauth2-proxy:latest) is the auth middleware. NocoDB is the primary UI at `nocodb.<DOMAIN>`.

**Why:** User wanted a lightweight auth layer supporting both Google OAuth and local admin htpasswd login without writing custom auth code. oauth2-proxy handles both in a single binary; Traefik ForwardAuth wires it in front of protected services.

**How to apply:**
- The ForwardAuth middleware is named `oauth2-auth@docker` — protected service labels reference it by this name.
- oauth2-proxy uses `--upstream=static://202` — it does NOT proxy to NocoDB. Traefik routes directly to NocoDB after ForwardAuth validates the session cookie.
- `/oauth2/*` routes on `nocodb.<DOMAIN>` go directly to oauth2-proxy (no ForwardAuth on that router).
- Cookie domain is `.${DOMAIN}` (leading dot) so the cookie works across all subdomains.
- Google OAuth redirect URI: `https://nocodb.<DOMAIN>/oauth2/callback` — register this exact URI in Google Cloud Console.
- Local admin users go in `infra/oauth2-proxy/htpasswd` (bcrypt, -B flag). Restart oauth2-proxy after changes.
- Cookie secret must be 16/24/32 bytes — generate with `openssl rand -base64 32 | head -c 32`.
- TLS via Let's Encrypt HTTP challenge. Certs stored in `traefik_certs` named volume.
- Traefik dashboard is NOT publicly routed — access via SSH tunnel to `127.0.0.1:8080` only.
- Dynamic Traefik config lives in `infra/traefik/dynamic/` — no restart needed when changed.

Network layout:
- `internal` bridge (internal:true) — db, redis, nocodb (app logic), oauth2-proxy talk here; Traefik cannot reach db or redis
- `web` bridge — Traefik, nocodb, oauth2-proxy; the public-facing ingress path
- Redis has NO host port binding and is on `internal` only
- db is loopback-bound on host (`127.0.0.1:5432`) for dev convenience; remove in prod
- cloudflare-ddns is on `web` — Docker's `internal:true` blocks ALL external connectivity (both inbound and outbound), so the DDNS container must be on `web` to reach the Cloudflare API. It has no inbound Traefik routes so it is not publicly reachable despite being on `web`.

Services and their networks:
- db: internal only
- redis: internal only
- nocodb: internal + web
- oauth2-proxy: internal + web
- traefik: web only
- cloudflare-ddns: web (needs outbound internet for IP lookups; no inbound Traefik routes so not publicly reachable)
