# Usage: make <target>
# Requires: Docker Desktop, Node 22+, npm 10+
#
# Makefile handles Docker infrastructure only.
# All app commands (test, crawl, migrate, scheduler) run from backend/:
#   cd backend && npm run <script>

COMPOSE      = docker compose -f docker-compose.dev.yml --env-file .env.dev
COMPOSE_PROD = docker compose -f docker-compose.prod.yml --env-file .env.production
BACKEND      = cd backend &&

# ── Local dev setup (uses .env) ──────────────────────────────────────────────

setup:
	@echo "==> Installing backend dependencies..."
	$(BACKEND) npm install
	@echo "==> Starting Postgres + NocoDB + MinIO..."
	$(COMPOSE) up -d
	@echo "==> Waiting for Postgres to be healthy..."
	@for i in 1 2 3 4 5 6 7 8 9 10; do \
		docker exec clinic_db pg_isready -U $${DB_USER:-admin} > /dev/null 2>&1 && break; \
		echo "    waiting... ($$i)"; sleep 2; \
	done
	@echo "==> Initialising database schema..."
	$(BACKEND) npm run db:init
	@echo "==> Bootstrapping NocoDB bases + connectors..."
	$(BACKEND) npm run noco:bootstrap
	@echo ""
	@echo "Setup complete."
	@echo "  NocoDB   → http://localhost:8010"
	@echo "  MinIO    → http://localhost:9001"
	@echo "  Postgres → localhost:5432"

# ── Production (uses .env.production) ────────────────────────────────────────
# Prerequisites on the RPI:
#   1. cp .env.example.prod .env.production  and fill in all values
#   2. Run: make prod-setup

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
	@echo "  NocoDB    → https://pk.vad37.com"
	@echo "  MinIO S3  → https://pks3.vad37.com"
	@echo "  Zalo hook → https://pkz7r.vad37.com"

# Rebuild and restart backend containers (after git pull / code change)
prod-deploy:
	$(COMPOSE_PROD) build backend-zalo backend-scheduler
	$(COMPOSE_PROD) up -d --no-deps backend-zalo backend-scheduler

# ── Cleanup ──────────────────────────────────────────────────────────────────

# Remove dev containers + volumes (DESTRUCTIVE)
clean:
	$(COMPOSE) down -v --remove-orphans

# Remove prod containers + volumes (DESTRUCTIVE)
prod-clean:
	$(COMPOSE_PROD) down -v --remove-orphans

.PHONY: setup prod-setup prod-deploy clean prod-clean
