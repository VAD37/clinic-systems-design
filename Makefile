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

# Build and start the API container locally (uses production-api Dockerfile target)
# Requires DB_API_PASSWORD in .env.dev (clinic_reader user must exist — run db:init first)
dev-api:
	$(COMPOSE) build backend-api
	$(COMPOSE) up -d backend-api
	@echo ""
	@echo "API running at http://localhost:3002"
	@echo "  GET http://localhost:3002/health"
	@echo "  GET http://localhost:3002/api/v1/clinic"

dev-api-logs:
	$(COMPOSE) logs -f backend-api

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
	$(COMPOSE_PROD) build backend-zalo backend-scheduler backend-api
	$(COMPOSE_PROD) up -d --no-deps backend-zalo backend-scheduler backend-api

# Deploy only the API container
prod-deploy-api:
	$(COMPOSE_PROD) build backend-api
	$(COMPOSE_PROD) up -d --no-deps backend-api

# Bust the Redis clinic config cache (forces next API request to re-read Postgres)
prod-cache-bust:
	docker exec clinic_redis redis-cli DEL clinic:config:v1

# ── Cleanup ──────────────────────────────────────────────────────────────────

# Remove dev containers + volumes (DESTRUCTIVE)
clean:
	$(COMPOSE) down -v --remove-orphans

# Remove prod containers + volumes (DESTRUCTIVE)
prod-clean:
	$(COMPOSE_PROD) down -v --remove-orphans

.PHONY: setup dev-api dev-api-logs prod-setup prod-deploy prod-deploy-api prod-cache-bust clean prod-clean
