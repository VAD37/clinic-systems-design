# Usage: make <target>
# Requires: Docker Desktop, Node 22+, npm 10+
# See README.md for full setup instructions.

COMPOSE = docker compose -f docker-compose.dev.yml
BACKEND = cd backend &&
PRESC_CONCURRENCY ?= 16

# ── First-time setup ───────────────────────────────────────────────────────────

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


# ── Local dev ─────────────────────────────────────────────────────────────────

dev:
	$(COMPOSE) up -d

down:
	$(COMPOSE) down

logs:
	$(COMPOSE) logs -f

# ── Database ──────────────────────────────────────────────────────────────────

db-init:
	$(BACKEND) npm run db:init
	$(BACKEND) npm run db:init:test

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

# ── Scheduler (run once, manual) ─────────────────────────────────────────────

# List one-shot scheduler + migration commands
jobs-help:
	@echo "Scheduler one-shot jobs:"
	@echo "  make cron-sync-patients-once"
	@echo "  make cron-integrity-check-once"
	@echo "  make cron-incremental-prescription-refresh-once"
	@echo "  make cron-reminder-check-once"
	@echo "  make cron-post-exam-check-once"
	@echo "  make cron-admin-digest-once"
	@echo ""
	@echo "Generic scheduler command:"
	@echo "  make cron-run-once JOB=sync-patients"
	@echo "  JOB values: sync-patients | integrity-check | incremental-prescription-refresh | reminder-check | post-exam-check | admin-digest"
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

cron-integrity-check-once:
	$(BACKEND) npm run scheduler:once:integrity-check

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

.PHONY: setup dev down logs db-init noco-bootstrap noco-sync scout crawl-debug crawl-activities xhr-map \
        crawl-patients-300 crawl-prescriptions-500 crawl-battle-test \
	crawl-snapshot-patients crawl-snapshot-prescriptions crawl-test-pagination crawl-test-paginate-40 \
	test-infra test-prescription test-prescriptions-40 migrate-prescriptions migrate-test-40 migrate-patients migrate-all \
	migrate-patients-limit migrate-prescriptions-limit \
	jobs-help cron-run-once cron-sync-patients-once cron-integrity-check-once \
	cron-incremental-prescription-refresh-once cron-reminder-check-once cron-post-exam-check-once cron-admin-digest-once \
        export-excel export-excel-recent scrape-patients scrape-invoice-details scrape-presc-details \
        scrape-prescriptions scrape-examlist fresh-crawl fresh-crawl-days \
        clean
