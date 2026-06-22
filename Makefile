# Usage: make <target>
# Requires: Docker, Node 22+, npm 10+, sops + age (for secrets targets)
#
# Makefile handles Docker infrastructure + secrets only.
# All app commands (test, crawl, migrate, scheduler) run from backend/:
#   cd backend && npm run <script>
# Local dev: Postgres/NocoDB/MinIO/Redis run via `npm run dev` against an
# externally-provided database (see .env.dev). There is no dev compose stack.

COMPOSE_PROD = docker compose -f docker-compose.prod.yml --env-file .env.production
BACKEND      = cd backend &&

# ── Secrets (SOPS + age) ─────────────────────────────────────────────────────
# Plain .env.production is gitignored. Encrypted secrets.production.env is committed.
# The .env extension lets SOPS auto-detect dotenv format (works with editor extensions).
# Authoring flow: edit .env.production locally → `make secrets-encrypt` → commit the .env.
# Deploy flow:    `git pull` on clinic-0 → `make secrets-decrypt` → `make prod-deploy`.

secrets-encrypt:
	sops --encrypt --filename-override secrets.production.env \
		.env.production > secrets.production.env
	@echo "==> secrets.production.env updated. Commit it."

secrets-decrypt:
	sops --decrypt secrets.production.env > .env.production
	@echo "==> .env.production written from secrets.production.env"

# Edit encrypted file in place (decrypts → $$EDITOR → re-encrypts).
secrets-edit:
	sops secrets.production.env

# ── Production (uses .env.production) ────────────────────────────────────────
# Prerequisites on the RPI:
#   1. cp .env.example.prod .env.production  and fill in all values
#   2. Run: make prod-setup

# Fresh-host bootstrap (Debian 12 VM, e.g. GCP) is a standalone script,
# not a make target — operator runs it once on the new host:
#   bash infra/scripts/gcp-bootstrap.sh

prod-setup:
	@echo "==> Installing backend dependencies..."
	$(BACKEND) npm install
	@echo "==> Building backend images..."
	$(COMPOSE_PROD) build
	@echo "==> Starting full production stack..."
	$(COMPOSE_PROD) up -d
	@echo "==> Waiting for Postgres to be healthy..."
	@for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do \
		docker exec clinic_db_prod pg_isready -U $${DB_USER:-admin} > /dev/null 2>&1 && break; \
		echo "    waiting... ($$i)"; sleep 3; \
	done
	@echo "==> Initialising clinic schema..."
	$(BACKEND) NODE_ENV=production DB_HOST=localhost npm run db:init
	@echo "==> Bootstrapping NocoDB..."
	$(COMPOSE_PROD) run --rm --no-deps -e NODE_ENV=production -e DB_HOST=db -e NOCODB_URL=http://nocodb:8080 backend-zalo node dist/db/noco-bootstrap.js
	@echo ""
	@echo "Production stack is up."
	@echo "  NocoDB    → https://pk.bsxuanctch.com"
	@echo "  MinIO S3  → https://pks3.bsxuanctch.com"

# Rebuild and restart backend containers (after git pull / code change).
# autoheal is a pulled image (no build) — listed in `up` so new deploys create
# it; it watches backend-scheduler's healthcheck and restarts it when wedged.
prod-deploy:
	$(COMPOSE_PROD) build backend-zalo backend-scheduler backend-api
	$(COMPOSE_PROD) up -d --no-deps backend-zalo backend-scheduler backend-api autoheal

# Deploy only the API container
prod-deploy-api:
	$(COMPOSE_PROD) build backend-api
	$(COMPOSE_PROD) up -d --no-deps backend-api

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

.PHONY: secrets-encrypt secrets-decrypt secrets-edit prod-setup prod-deploy prod-deploy-api prod-cache-bust prod-backup-now prod-healthcheck-now
