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

.PHONY: setup dev down logs db-init noco-bootstrap scout crawl-debug crawl-activities xhr-map \
        export-excel export-excel-recent scrape-patients scrape-invoice-details scrape-presc-details \
        scrape-prescriptions scrape-examlist fresh-crawl fresh-crawl-days \
        clean
