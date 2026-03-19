# Usage: make <target>
# Set RPI_HOST in your shell or .env.local: export RPI_HOST=pi@192.168.x.x

RPI_HOST ?= pi@raspberrypi.local
REMOTE_DIR ?= ~/clinic-backend

# ── Local dev ─────────────────────────────────────────────────────────────────

dev:
	docker compose up --build backend db redis

dev-detach:
	docker compose up --build -d backend db redis

down:
	docker compose down

logs:
	docker compose logs -f backend

# ── Crawler ───────────────────────────────────────────────────────────────────

crawl-debug:
	docker compose run --rm crawler --action=debug

crawl-export:
	docker compose run --rm crawler --action=export-patients

crawl-search:
	docker compose run --rm crawler --action=search --query="$(QUERY)"

# ── Deploy to RPi5 ────────────────────────────────────────────────────────────

deploy:
	ssh $(RPI_HOST) "cd $(REMOTE_DIR) && git pull && docker compose up --build -d"

deploy-setup:
	ssh $(RPI_HOST) "git clone . $(REMOTE_DIR) || true"
	scp .env $(RPI_HOST):$(REMOTE_DIR)/.env

# ── Maintenance ───────────────────────────────────────────────────────────────

clean:
	docker compose down -v --remove-orphans

.PHONY: dev dev-detach down logs deploy deploy-setup clean
