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
# Plain .env.production is gitignored. Encrypted .env.production.sops is committed.
# Authoring flow: edit .env.production locally → `make secrets-encrypt` → commit .sops.
# Deploy flow:    `git pull` on clinic-0 → `make secrets-decrypt` → `make prod-deploy`.

secrets-encrypt:
	sops --encrypt --input-type dotenv --output-type dotenv \
		--filename-override .env.production.sops .env.production > .env.production.sops
	@echo "==> .env.production.sops updated. Commit it."

secrets-decrypt:
	sops --decrypt --input-type dotenv --output-type dotenv \
		.env.production.sops > .env.production
	@echo "==> .env.production written from .env.production.sops"

# Edit encrypted file in place (decrypts → \$$EDITOR → re-encrypts).
secrets-edit:
	sops --input-type dotenv --output-type dotenv .env.production.sops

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
	@echo "  NocoDB    → https://pk.bsxuanctch.com"
	@echo "  MinIO S3  → https://pks3.bsxuanctch.com"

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

# Remove prod containers + volumes (DESTRUCTIVE)
prod-clean:
	$(COMPOSE_PROD) down -v --remove-orphans

.PHONY: secrets-encrypt secrets-decrypt secrets-edit prod-setup prod-deploy prod-deploy-api prod-cache-bust prod-clean
