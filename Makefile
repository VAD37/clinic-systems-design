# Usage: make <target>
# Requires: Docker Desktop, Node 22+, npm 10+
# See README.md for full setup instructions.

COMPOSE = docker compose -f docker-compose.dev.yml
BACKEND = cd backend &&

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
	@echo ""
	@echo "Setup complete."
	@echo "  NocoDB → http://localhost:8010 (log in, then connect Postgres manually)"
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
	$(BACKEND) npm run test:crawler:prescriptions:40

# Full prescription migration to DB (all prescriptions)
migrate-prescriptions:
	$(BACKEND) npm run migrate:prescriptions

# Migration test: 40 patients in 2 batches, no cache cleanup (keeps files for inspection)
migrate-test-40:
	$(BACKEND) npm run migrate:test:40

# Full patient migration to DB + MinIO (cleans up local cache after upload)
migrate-patients:
	$(BACKEND) npm run migrate:patients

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

# ── Sprint 1: Excel Export + HTML Scraper ─────────────────────────────────────

# Deprecated: not all Excel or command is needed.
# # Download Excel exports from vietmis.vn for all exportable entities (full date range)
# export-excel:
# 	$(BACKEND) npm run crawler -- --action=excel-export --target=all --mode=full

# # Same but last 7 days only (for daily/weekly refresh)
# export-excel-recent:
# 	$(BACKEND) npm run crawler -- --action=excel-export --target=all --mode=recent

# # Scrape all patient list pages to xlsx (~2480 rows across ~13 pages)
# scrape-patients:
# 	$(BACKEND) npm run crawler -- --action=scrape-patients

# # Scrape invoice detail pages (auto-loads codes from latest bills export)
# scrape-invoice-details:
# 	$(BACKEND) npm run crawler -- --action=scrape-invoice-details

# # Scrape prescription detail pages (requires --codes=DT... or --source=file.xlsx)
# scrape-presc-details:
# 	$(BACKEND) npm run crawler -- --action=scrape-presc-details

# # Scrape Đơn thuốc list to xlsx (all prescriptions, HTML scrape)
# scrape-prescriptions:
# 	$(BACKEND) npm run crawler -- --action=scrape-prescriptions

# # Scrape Danh sách BN khám (exam list) to xlsx — includes phone + notes columns
# scrape-examlist:
# 	$(BACKEND) npm run crawler -- --action=scrape-examlist

# # Daily fresh crawl: plist01 (last 1 day) + /presc detail for each → combined xlsx
# fresh-crawl:
# 	$(BACKEND) npm run crawler -- --action=fresh-crawl

# # Fresh crawl for last N days (e.g. make fresh-crawl-days DAYS=7)
# fresh-crawl-days:
# 	$(BACKEND) npm run crawler -- --action=fresh-crawl --days=$(DAYS)

# # Export medicine-level prescription data (single full export, may timeout on large datasets)
# export-presc-medicines:
# 	$(BACKEND) npm run crawler -- --action=export-presc-medicines

# # Same but month-by-month (safer for large datasets)
# export-presc-medicines-chunked:
# 	$(BACKEND) npm run crawler -- --action=export-presc-medicines --mode=chunked --from=2020-01

# ── Maintenance ───────────────────────────────────────────────────────────────

# Remove all containers AND volumes (destructive — deletes all DB data)
clean:
	$(COMPOSE) down -v --remove-orphans

.PHONY: setup dev down logs db-init noco-bootstrap noco-sync scout crawl-debug crawl-activities xhr-map \
        crawl-patients-300 crawl-prescriptions-500 crawl-battle-test \
	crawl-snapshot-patients crawl-snapshot-prescriptions crawl-test-pagination crawl-test-paginate-40 \
        test-infra test-prescription test-prescriptions-40 migrate-prescriptions migrate-test-40 migrate-patients \
        export-excel export-excel-recent scrape-patients scrape-invoice-details scrape-presc-details \
        scrape-prescriptions scrape-examlist fresh-crawl fresh-crawl-days \
        clean
