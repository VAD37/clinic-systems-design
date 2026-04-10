# ─── base ─────────────────────────────────────────────────────────────────────
FROM node:22-alpine AS base
WORKDIR /app
COPY package*.json ./

# ─── dev (webhook + cron, hot reload) ────────────────────────────────────────
FROM base AS dev
RUN npm install
COPY . .
CMD ["npm", "run", "dev"]

# ─── dev-crawler (includes Playwright + Chromium) ────────────────────────────
FROM base AS dev-crawler
RUN npm install
RUN npx playwright install --with-deps chromium
COPY . .
CMD ["npm", "run", "crawler", "--", "--action=debug"]

# ─── builder ──────────────────────────────────────────────────────────────────
FROM base AS builder
RUN npm ci
COPY . .
RUN npm run build

# ─── production (webhook + cron, lean) ───────────────────────────────────────
FROM node:22-alpine AS production
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
EXPOSE 3000
CMD ["node", "dist/index.js"]

# ─── production-scheduler (cron + crawler jobs — requires Playwright) ────────
# Uses Debian (bookworm-slim) — Playwright's prebuilt Chromium is glibc-only,
# won't run on Alpine (musl). Matches production-crawler base.
FROM node:22-bookworm-slim AS production-scheduler
WORKDIR /app
COPY package*.json ./
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --omit=dev
RUN npx playwright install --with-deps chromium
RUN mkdir -p /data/cache
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/config ./config
EXPOSE 3001
CMD ["node", "dist/index-scheduler.js"]

# ─── production-api (public read-only API for Zalo mini app) ─────────────────
FROM node:22-alpine AS production-api
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
EXPOSE 3002
CMD ["node", "dist/index-api.js"]

# ─── production-zalo (webhook server only) ────────────────────────────────────
FROM node:22-alpine AS production-zalo
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
EXPOSE 3000
CMD ["node", "dist/index-zalo.js"]

# ─── production-crawler (Playwright-bundled Chromium, Debian-based) ──────────
# Must use a glibc image — Playwright's prebuilt Chromium is glibc-only and
# will not run on Alpine (musl). Playwright installs its own pinned Chromium
# version so there's no dependency on the host system's browser package.
FROM node:22-bookworm-slim AS production-crawler
WORKDIR /app
COPY package*.json ./
# Skip postinstall download; we install explicitly below so the layer is cached.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --omit=dev
RUN npx playwright install --with-deps chromium
RUN mkdir -p /data/cache
COPY --from=builder /app/dist ./dist
CMD ["node", "dist/services/crawler/index.js"]
