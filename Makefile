# Usage: make <target>
# Requires: Docker Desktop, Node 22+, npm 10+
# See README.md for full setup instructions.

COMPOSE      = docker compose -f docker-compose.dev.yml
COMPOSE_PROD = docker compose -f docker-compose.prod.yml --env-file .env.production
PROD_NETWORK = clinic-backend_prodnet
BACKEND = cd backend &&
PRESC_CONCURRENCY ?= 16

# ── First-time DEV setup ───────────────────────────────────────────────────────────

# Full first-time setup in one command
setup:
	@echo "==> Installing backend dependencies..."
	$(BACKEND) npm install
	@echo "==> Starting Postgres + NocoDB..."
	$(COMPOSE) up -d
	@echo "==> Waiting for Postgres to be healthy..."
	@sleep 5
	@echo "==> Initialising database schema..."
	$(BACKEND) npm run db:init
	$(BACKEND) npm run db:init:test
	@echo "==> Bootstrapping NocoDB bases + connectors..."
	$(BACKEND) npm run noco:bootstrap
	@echo ""
	@echo "Setup complete."
	@echo "  NocoDB → http://localhost:8010"
	@echo "  Bases created: Main (DB_NAME), Test (DB_NAME_test)"
	@echo "  Run 'make scout' to explore the vietmis.vn website"


# ── Production ────────────────────────────────────────────────────────────────
# Prerequisites on the RPI:
#   1. cp .env.example.prod .env.production  and fill in all values
#   2. Run: make prod-setup

# First-time production setup: install deps, init DB schema, bring up full stack.
# Does NOT run patient/prescription migrations — run `make prod-migrate` separately
# once the stack is healthy (migrations need Playwright and take a long time).
prod-setup:
	@echo "==> Installing backend dependencies..."
	$(BACKEND) npm install
	@echo "==> Starting Postgres..."
	$(COMPOSE_PROD) up -d db
	@echo "==> Waiting for Postgres to be healthy (port 5432 on localhost)..."	
	@echo "==> Initialising clinic schema..."
	$(BACKEND) DB_HOST=localhost npm run db:init
	@echo "==> Starting full production stack..."
	$(COMPOSE_PROD) up -d
	@echo ""
	@echo "Stack is starting. Services available once Cloudflare tunnel connects:"
	@echo "  NocoDB    → https://pk.vad37.com"
	@echo "  Authentik → https://pk.oauth.vad37.com"
	@echo ""
	@echo "Next steps:"
	@echo "  1. make prod-blueprint        (apply Authentik OIDC config — run once after stack is up)"
	@echo "  2. Log into Authentik → Directory → Groups → admins → add your user"
	@echo "  3. make prod-noco-bootstrap   (register clinic DB in NocoDB)"
	@echo "  4. make prod-migrate          (first-time patient + prescription migration)"

prod-setup-full: prod-setup prod-noco-bootstrap

# First-time patient + prescription migration.
# Runs the full Playwright crawler in a temporary container on prodnet.
# Requires the full stack running and healthy (run make prod-setup first).
prod-migrate:
	@echo "==> Building crawler image..."
	docker build --target production-crawler -t clinic-crawler ./backend
	@echo "==> Migrating patients (full scrape → DB + MinIO)..."
	docker run --rm \
		--network $(PROD_NETWORK) \
		--env-file .env.production \
		-e DB_HOST=db \
		-e MINIO_ENDPOINT=http://minio:9000 \
		-e NOCODB_URL=http://nocodb:8080 \
		clinic-crawler node dist/services/crawler/index.js --action=migrate-patients
	@echo "==> Migrating prescriptions (concurrency=$(PRESC_CONCURRENCY))..."
	docker run --rm \
		--network $(PROD_NETWORK) \
		--env-file .env.production \
		-e DB_HOST=db \
		-e MINIO_ENDPOINT=http://minio:9000 \
		-e NOCODB_URL=http://nocodb:8080 \
		clinic-crawler node dist/services/crawler/index.js --action=migrate-prescriptions --concurrency=$(PRESC_CONCURRENCY)
	@echo "==> Migration complete."

# Start production stack (already configured)
prod-up:
	$(COMPOSE_PROD) up -d

# Stop production stack
prod-down:
	$(COMPOSE_PROD) down

# Tail logs (all services); optionally filter: make prod-logs SVC=backend-zalo
prod-logs:
	$(COMPOSE_PROD) logs -f $(SVC)

# Re-init DB schema without destroying data (safe to re-run)
prod-db-init:
	$(BACKEND) DB_HOST=localhost npm run db:init

# Manually create noco + authentik databases when init-prod-dbs.sql didn't run
# (e.g. volume was not fully fresh, or first boot failed). Safe to re-run — skips existing databases.
prod-db-create:
	docker exec $$(docker ps -qf "name=clinic_db") psql -U $${DB_USER:-admin} -d postgres -c 'CREATE DATABASE "noco";' || true
	docker exec $$(docker ps -qf "name=clinic_db") psql -U $${DB_USER:-admin} -d postgres -c 'CREATE DATABASE "authentik";' || true

# Rebuild and restart both backend containers (after a code deploy)
prod-deploy:
	$(COMPOSE_PROD) build backend-zalo backend-scheduler
	$(COMPOSE_PROD) up -d --no-deps backend-zalo backend-scheduler

# Restart only the OIDC auth stack (after updating OIDC_CLIENT_SECRET)
prod-restart-auth:
	$(COMPOSE_PROD) restart authentik-server authentik-worker traefik-forward-auth

# Force-apply the Authentik blueprint (safe to re-run — idempotent).
# Use when: first boot, after prod-clean, or if OIDC app is missing/broken.
prod-blueprint:
	docker exec clinic_authentik_worker sh -c "ak apply_blueprint /blueprints/custom/clinic.yaml"
	$(COMPOSE_PROD) restart traefik-forward-auth

# Bootstrap NocoDB from a one-off backend container on prodnet.
# Uses Docker service names so NocoDB and Postgres are reached internally.
prod-noco-bootstrap:
	$(COMPOSE_PROD) run --rm --no-deps -e DB_HOST=db -e NOCODB_URL=http://nocodb:8080 backend-zalo node dist/db/noco-bootstrap.js

# Run the backup script immediately (don't wait for 23:00 cron)
prod-backup-now:
	docker exec clinic_backup /backup.sh

# Hard reset: destroy all volumes (DESTRUCTIVE — deletes all data)
prod-clean:
	$(COMPOSE_PROD) down -v --remove-orphans

# ── Local dev ─────────────────────────────────────────────────────────────────

dev:
	$(COMPOSE) up -d

down:
	$(COMPOSE) down

logs:
	$(COMPOSE) logs -f

# ── DEV Database ──────────────────────────────────────────────────────────────────

db-init:
	$(BACKEND) npm run db:init
	$(BACKEND) npm run db:init:test

# Preview config sync without writing (reads backend/config/clinic-config.prod.json)
db-sync-config-dry:
	$(BACKEND) npm run db:sync-config -- --dry-run

# Push clinic-config.prod.json → clinic_config table (safe to re-run, never deletes keys)
db-sync-config:
	$(BACKEND) npm run db:sync-config

# Same as db-sync-config but runs against the production stack on prodnet
prod-sync-config:
	$(COMPOSE_PROD) run --rm --no-deps \
		-e DB_HOST=db \
		backend-scheduler \
		node dist/db/sync-config.js

noco-bootstrap:
	$(BACKEND) npm run noco:bootstrap

noco-sync:
	$(BACKEND) npm run noco:sync

# ── Crawler ───────────────────────────────────────────────────────────────────

# Explore vietmis.vn structure, take screenshots, write docs/agents/vietmis-site-findings.md
scout:
	$(BACKEND) npm run crawler -- --action=scout

crawl-debug:
	$(BACKEND) npm run crawler -- --action=debug

crawl-activities:
	$(BACKEND) npm run crawler -- --action=snapshot-activities

# Deep XHR discovery — visit all pages, intercept all API calls, brute-force ajaxh.axd
xhr-map:
	$(BACKEND) npm run crawler -- --action=xhr-map

# Capped patient run: first 300 BN IDs from list HTML, then GET /patient/{BN...}
crawl-patients-300:
	$(BACKEND) npm run crawler -- --action=scrape-patient-details --limit=300

# Capped prescription run: IDs from list HTML, then GET /presc/{DT...}
crawl-prescriptions-500:
	$(BACKEND) npm run crawler -- --action=scrape-presc-details --discover=html --limit=500

# Full battle test requested by clinic workflow
crawl-battle-test:
	$(BACKEND) npm run crawler -- --action=scrape-patient-details --limit=300
	$(BACKEND) npm run crawler -- --action=scrape-presc-details --discover=html --limit=500

# MHTML snapshots — capture full page with all JS/CSS/images inlined
crawl-snapshot-patients:
	$(BACKEND) npm run crawler -- --action=snapshot-page --url=https://clinic.vietmis.vn/_a1_1-117_14-patient_2-1.html

crawl-snapshot-prescriptions:
	$(BACKEND) npm run crawler -- --action=snapshot-page --url=https://clinic.vietmis.vn/_a1_1-117_14-presc_2-1.html

# Integration test for pagination + page-size behavior on live Vietmis lists
crawl-test-pagination:
	$(BACKEND) npm run test:crawler:pagination

# Pagination smoke test: 40 items across 2 pages, no max-page-size change
crawl-test-paginate-40:
	$(BACKEND) npm run test:crawler:paginate-40

# Infrastructure health check: DB write/read/delete + MinIO upload/verify/delete
test-infra:
	$(BACKEND) npm run test:infra

# Unit test: scrape DT260225004 + write to DB + verify (uses test prescription)
test-prescription:
	$(BACKEND) npm run test:crawler:prescription

# Migration test: 40 prescriptions scraped from list → DB (keeps rows for inspection)
test-prescriptions-40:
	$(BACKEND) npm run migrate -- --action=migrate-prescriptions --limit=40 --concurrency=$(PRESC_CONCURRENCY)

# Full prescription migration to DB (all prescriptions)
migrate-prescriptions:
	$(BACKEND) npm run migrate -- --action=migrate-prescriptions --concurrency=$(PRESC_CONCURRENCY)

# Bounded prescription migration (safe test run)
# Usage: make migrate-prescriptions-limit LIMIT=100 [PRESC_CONCURRENCY=8]
migrate-prescriptions-limit:
	$(BACKEND) npm run migrate -- --action=migrate-prescriptions --limit=$(LIMIT) --concurrency=$(PRESC_CONCURRENCY)

# Migration test: 40 patients in 2 batches, no cache cleanup (keeps files for inspection)
migrate-test-40:
	$(BACKEND) npm run migrate -- --action=migrate-patients --limit=40

# Full patient migration to DB + MinIO (cleans up local cache after upload)
migrate-patients:
	$(BACKEND) npm run migrate:patients

# Bounded patient migration (safe test run)
# Usage: make migrate-patients-limit LIMIT=100
migrate-patients-limit:
	$(BACKEND) npm run migrate -- --action=migrate-patients --limit=$(LIMIT)

# Full migration: patients then prescriptions
migrate-all:
	$(BACKEND) npm run migrate:patients
	$(BACKEND) npm run migrate:prescriptions

# ── One-off prod containers (build → run → auto-destroy) ─────────────────────
# prod-run         — uses backend-scheduler image (no Playwright — cron/DB/MinIO only)
# prod-run-crawler — uses production-crawler image (Playwright + Chromium — migrations)
#
# Both run on prodnet so they reach db:5432 and minio:9000 by Docker service name.
# Container is removed automatically on exit (--rm).
#
# Usage:
#   make prod-run CMD="node dist/services/vietmis-crawler/integration/run-infra-test.js"
#   make prod-run-crawler CMD="node dist/services/crawler/index.js --action=migrate-patients --limit=100"
#
prod-run:
	$(COMPOSE_PROD) run --rm --no-deps \
		-e DB_HOST=db \
		-e MINIO_ENDPOINT=http://minio:9000 \
		-e NOCODB_URL=http://nocodb:8080 \
		backend-scheduler \
		$(CMD)

prod-run-crawler:
	@echo "==> Building production-crawler image (Playwright + Chromium)..."
	docker build --target production-crawler -t clinic-crawler ./backend
	docker run --rm \
		--network $(PROD_NETWORK) \
		--env-file .env.production \
		-e DB_HOST=db \
		-e MINIO_ENDPOINT=http://minio:9000 \
		-e NOCODB_URL=http://nocodb:8080 \
		-v clinic-backend_cache_data:/data/cache \
		clinic-crawler \
		$(CMD)

# ── Scheduler (run once, manual) ─────────────────────────────────────────────

# List one-shot scheduler + migration commands
jobs-help:
	@echo "Scheduler one-shot jobs:"
	@echo "  make cron-sync-patients-once"
	@echo "  make cron-daily-maintenance-once"
	@echo "  make cron-incremental-prescription-refresh-once"
	@echo "  make cron-reminder-check-once"
	@echo "  make cron-post-exam-check-once"
	@echo "  make cron-admin-digest-once"
	@echo ""
	@echo "Generic scheduler command:"
	@echo "  make cron-run-once JOB=sync-patients"
	@echo "  JOB values: sync-patients | daily-maintenance | incremental-prescription-refresh | reminder-check | post-exam-check | admin-digest"
	@echo ""
	@echo "Migration jobs:"
	@echo "  make migrate-patients"
	@echo "  make migrate-patients-limit LIMIT=100"
	@echo "  make migrate-prescriptions            (default PRESC_CONCURRENCY=$(PRESC_CONCURRENCY))"
	@echo "  make migrate-prescriptions-limit LIMIT=100 [PRESC_CONCURRENCY=8]"
	@echo "  make migrate-all"
	@echo "  make migrate-test-40"

# Generic one-shot cron runner. Example: make cron-run-once JOB=sync-patients
cron-run-once:
	$(BACKEND) npm run scheduler:once:$(JOB)

cron-sync-patients-once:
	$(BACKEND) npm run scheduler:once:sync-patients

cron-daily-maintenance-once:
	$(BACKEND) npm run scheduler:once:daily-maintenance

cron-incremental-prescription-refresh-once:
	$(BACKEND) npm run scheduler:once:incremental-prescription-refresh

cron-reminder-check-once:
	$(BACKEND) npm run scheduler:once:reminder-check

cron-post-exam-check-once:
	$(BACKEND) npm run scheduler:once:post-exam-check

cron-admin-digest-once:
	$(BACKEND) npm run scheduler:once:admin-digest

# Incremental refresh: detect new patients + re-sync recently updated (default --days=3)
refresh-patients:
	$(BACKEND) npm run refresh:patients

# Refresh with custom window: make refresh-patients-days DAYS=7
refresh-patients-days:
	$(BACKEND) npm run crawler -- --action=refresh-patients --days=$(DAYS)

# Live scrape: full patient profile + all prescriptions + medicines (Playwright)
# Usage: make report-patient BN=BN260225002
report-patient:
	$(BACKEND) npm run report:patient -- --patient=$(BN)

# DB hot load: patients + prescriptions + medicines from Postgres (fallback only)
# Usage: make report-db               (all, up to 50)
#        make report-db BN=BN260225002 (single patient)
report-db:
	$(BACKEND) npm run report:db -- $(if $(BN),--patient=$(BN),)

# ── Maintenance ───────────────────────────────────────────────────────────────

# Remove all containers AND volumes (destructive — deletes all DB data)
clean:
	$(COMPOSE) down -v --remove-orphans

.PHONY: prod-setup prod-migrate prod-up prod-down prod-logs prod-db-init prod-db-create prod-deploy prod-restart-auth prod-blueprint prod-noco-bootstrap prod-backup-now prod-clean prod-run prod-run-crawler prod-sync-config \
        setup dev down logs db-init db-sync-config db-sync-config-dry noco-bootstrap noco-sync scout crawl-debug crawl-activities xhr-map \
        crawl-patients-300 crawl-prescriptions-500 crawl-battle-test \
	crawl-snapshot-patients crawl-snapshot-prescriptions crawl-test-pagination crawl-test-paginate-40 \
	test-infra test-prescription test-prescriptions-40 migrate-prescriptions migrate-test-40 migrate-patients migrate-all \
	migrate-patients-limit migrate-prescriptions-limit \
	jobs-help cron-run-once cron-sync-patients-once cron-daily-maintenance-once \
	cron-incremental-prescription-refresh-once cron-reminder-check-once cron-post-exam-check-once cron-admin-digest-once \
        export-excel export-excel-recent scrape-patients scrape-invoice-details scrape-presc-details \
        scrape-prescriptions scrape-examlist fresh-crawl fresh-crawl-days \
        clean
