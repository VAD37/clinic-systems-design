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

# ─── production-scheduler (cron jobs only, no Playwright) ────────────────────
FROM node:22-alpine AS production-scheduler
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
EXPOSE 3001
CMD ["node", "dist/index-scheduler.js"]

# ─── production-zalo (webhook server only) ────────────────────────────────────
FROM node:22-alpine AS production-zalo
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
EXPOSE 3000
CMD ["node", "dist/index-zalo.js"]

# ─── production-crawler (includes Chromium) ──────────────────────────────────
FROM node:22-alpine AS production-crawler
RUN apk add --no-cache chromium nss freetype harfbuzz ca-certificates ttf-freefont
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium-browser
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
CMD ["node", "dist/services/crawler/index.js"]
