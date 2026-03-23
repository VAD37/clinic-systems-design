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

# ── Maintenance ───────────────────────────────────────────────────────────────

# Remove all containers AND volumes (destructive — deletes all DB data)
clean:
	$(COMPOSE) down -v --remove-orphans

.PHONY: setup dev down logs db-init noco-bootstrap scout crawl-debug crawl-activities xhr-map clean
