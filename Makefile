# Usage: make <target>
# Requires: Docker, Node 22+, npm 10+, sops + age (for secrets targets)
#
# Makefile handles Docker infrastructure + secrets only.
# All app commands (test, crawl, migrate, scheduler) run from backend/:
#   cd backend && npm run <script>
# Local dev: Postgres/NocoDB/MinIO/Redis run via `npm run dev` against an
# externally-provided database (see .env.dev). There is no dev compose stack.

COMPOSE_PROD = docker compose -f docker-compose.prod.yml
BACKEND      = cd backend &&

# ── Secrets (SOPS + age) ─────────────────────────────────────────────────────
# The encrypted secrets.production.env is committed; the plaintext is NEVER
# written to disk. Every command that needs production secrets is wrapped in
# `sops exec-env`, which decrypts in memory, injects the values into the child
# process environment, and drops them when the process exits. Compose then reads
# those vars for both `${VAR}` interpolation and null-valued `environment:`
# pass-through keys (see the x-backend-env anchor in docker-compose.prod.yml).
#
# This replaces the old `make secrets-decrypt` → plaintext .env.production →
# `env_file:` flow. There is deliberately NO target that writes .env.production
# to disk: a lingering plaintext secrets file is exactly the practice this
# removes. Inspect a value with `make prod-run CMD='printenv DB_PASSWORD'`.
#
# Decryption needs the host's age key. sops looks in $$SOPS_AGE_KEY_FILE, then
# ~/.config/sops/age/keys.txt. Authoring flow: edit .env.production locally →
# `make secrets-encrypt` → commit the encrypted secrets.production.env → then
# `rm .env.production` so no plaintext lingers.
SOPS_ENV = sops exec-env secrets.production.env

secrets-encrypt:
	sops --encrypt --filename-override secrets.production.env \
		.env.production > secrets.production.env
	@echo "==> secrets.production.env updated. Commit it, then rm .env.production."

# Edit encrypted file in place (decrypts → $$EDITOR → re-encrypts). No plaintext
# ever lands on disk.
secrets-edit:
	sops secrets.production.env

# Run an arbitrary command with production secrets injected into its environment.
# Nothing is written to disk. Examples:
#   make prod-run CMD='docker compose -f docker-compose.prod.yml up -d backup'
#   make prod-run CMD='printenv DB_PASSWORD'
prod-run:
	$(SOPS_ENV) '$(CMD)'

# ── Production ───────────────────────────────────────────────────────────────
# Prerequisites on the host:
#   1. cp .env.example .env.production  and fill in all values (see PROD ONLY section)
#   2. make secrets-encrypt   (then rm .env.production — it must not linger)
#   3. Register the host's age key (see infra/scripts/auto-deploy.sh header),
#      then: make prod-setup
#
# Fresh-host bootstrap (installs docker/sops/age, swap, etc.) is a standalone
# script, not a make target — operator runs it once on the new host.

prod-setup:
	@echo "==> Installing backend dependencies..."
	$(BACKEND) npm install
	@echo "==> Building + starting full production stack..."
	$(SOPS_ENV) '$(COMPOSE_PROD) build'
	$(SOPS_ENV) '$(COMPOSE_PROD) up -d'
	@echo "==> Waiting for Postgres to be healthy..."
	@for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do \
		docker exec clinic_db_prod pg_isready -U $${DB_USER:-admin} > /dev/null 2>&1 && break; \
		echo "    waiting... ($$i)"; sleep 3; \
	done
	@echo "==> Initialising clinic schema..."
	$(SOPS_ENV) 'cd backend && NODE_ENV=production DB_HOST=localhost npm run db:init'
	@echo "==> Bootstrapping NocoDB..."
	$(SOPS_ENV) '$(COMPOSE_PROD) run --rm --no-deps -e NODE_ENV=production -e DB_HOST=db -e NOCODB_URL=http://nocodb:8080 backend-zalo node dist/db/noco-bootstrap.js'
	@echo ""
	@echo "Production stack is up."
	@echo "  NocoDB    → https://pk.bsxuanctch.com"
	@echo "  MinIO S3  → https://pks3.bsxuanctch.com"

# Start / stop the full stack (secrets injected in-memory).
prod-up:
	$(SOPS_ENV) '$(COMPOSE_PROD) up -d'

prod-down:
	$(SOPS_ENV) '$(COMPOSE_PROD) down'

# Rebuild and restart backend containers (after git pull / code change).
# autoheal is a pulled image (no build) — listed in `up` so new deploys create
# it; it watches backend-scheduler's healthcheck and restarts it when wedged.
prod-deploy:
	$(SOPS_ENV) '$(COMPOSE_PROD) build backend-zalo backend-scheduler backend-api && $(COMPOSE_PROD) up -d --no-deps backend-zalo backend-scheduler backend-api autoheal'

# Deploy only the API container
prod-deploy-api:
	$(SOPS_ENV) '$(COMPOSE_PROD) build backend-api && $(COMPOSE_PROD) up -d --no-deps backend-api'

# Bust the Redis clinic config cache (forces next API request to re-read Postgres)
prod-cache-bust:
	docker exec clinic_redis redis-cli DEL clinic:config:v1

# Trigger the backup script immediately (instead of waiting for 23:00 VN cron)
prod-backup-now:
	docker exec clinic_backup /backup.sh

# Run the daily health report once now (instead of waiting for the 07:00 VN cron).
# Prints the board and emails only if something is down. Append --force-email to
# the node command to force an email even when healthy (SMTP smoke test).
prod-healthcheck-now:
	docker exec clinic_backend_api node dist/scripts/run-health-report.js

.PHONY: secrets-encrypt secrets-edit prod-run prod-setup prod-up prod-down prod-deploy prod-deploy-api prod-cache-bust prod-backup-now prod-healthcheck-now
