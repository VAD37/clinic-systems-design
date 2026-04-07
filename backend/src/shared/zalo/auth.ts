/**
 * shared/zalo/auth.ts — Zalo OA access token management.
 *
 * Token lifecycle:
 *   - Access token:  25 hours validity
 *   - Refresh token: 3 months, single-use (each refresh returns a new pair)
 *
 * Architecture:
 *   - backend-scheduler is the sole writer (startup + cron every 20h)
 *   - Other services read from in-memory cache; on auth failure they call
 *     invalidateCache() then retry, which re-reads the JSON file (scheduler
 *     may have refreshed it)
 *
 * Token storage: .secrets/zalo-tokens.json (file-based, not DB).
 */

import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { config } from "../config";
import { logger } from "../logger";

import { ZaloApiError } from "./errors";

const SVC = "zalo:auth";

// ── Token file schema ────────────────────────────────────────────────────────

interface TokenFile {
  access_token:  string;
  refresh_token: string;
  expires_at:    string; // ISO 8601
}

// ── In-memory cache ──────────────────────────────────────────────────────────

let cachedToken: { value: string; expiresAt: Date } | null = null;

const REFRESH_BUFFER_MS = 60 * 60 * 1000; // 1 hour before expiry → refresh

// ── File helpers ─────────────────────────────────────────────────────────────

function tokensPath(): string {
  return resolve(config.zalo.secretsDir, "zalo-tokens.json");
}

async function readTokensFile(): Promise<TokenFile> {
  const raw = await readFile(tokensPath(), "utf-8");
  return JSON.parse(raw) as TokenFile;
}

async function writeTokensFile(tokens: TokenFile): Promise<void> {
  await writeFile(tokensPath(), JSON.stringify(tokens, null, 2) + "\n", "utf-8");
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Get a valid OA access token. Uses in-memory cache when possible.
 * If token is about to expire (<1h), triggers a refresh.
 * If no cache, reads from JSON file.
 */
export async function getAccessToken(): Promise<string> {
  // 1. Cached and fresh → return immediately
  if (cachedToken && cachedToken.expiresAt.getTime() - Date.now() > REFRESH_BUFFER_MS) {
    return cachedToken.value;
  }

  // 2. Cached but about to expire → try refresh
  if (cachedToken && cachedToken.expiresAt.getTime() - Date.now() <= REFRESH_BUFFER_MS) {
    try {
      await refreshTokens();
      return cachedToken!.value;
    } catch (err) {
      logger.warn(SVC, "proactive refresh failed, using current token", {
        err: err instanceof Error ? err.message : String(err),
      });
      // Still valid (just close to expiry) — return what we have
      if (cachedToken.expiresAt.getTime() > Date.now()) {
        return cachedToken.value;
      }
    }
  }

  // 3. No cache → read file
  const file = await readTokensFile();
  if (!file.access_token) {
    throw new ZaloApiError(-216, "No access token in .secrets/zalo-tokens.json — paste tokens from Zalo API Explorer", "oa");
  }

  cachedToken = {
    value: file.access_token,
    expiresAt: file.expires_at ? new Date(file.expires_at) : new Date(0),
  };

  // If loaded token is already near expiry, try refresh
  if (cachedToken.expiresAt.getTime() - Date.now() <= REFRESH_BUFFER_MS) {
    try {
      await refreshTokens();
    } catch (err) {
      logger.warn(SVC, "refresh after file load failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return cachedToken.value;
}

/**
 * Refresh access token using the refresh token.
 * Writes new token pair to JSON file and updates in-memory cache.
 * Only backend-scheduler should call this in production.
 */
export async function refreshTokens(): Promise<void> {
  const file = await readTokensFile();
  if (!file.refresh_token) {
    throw new ZaloApiError(-14014, "No refresh token in .secrets/zalo-tokens.json — paste tokens from Zalo API Explorer", "oauth");
  }

  const oldAccessPrefix = file.access_token.slice(0, 10);

  const body = new URLSearchParams({
    refresh_token: file.refresh_token,
    app_id:        config.zalo.appId(),
    grant_type:    "refresh_token",
  });

  const res = await fetch("https://oauth.zaloapp.com/v4/oa/access_token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "secret_key":   config.zalo.secretKey(),
    },
    body: body.toString(),
  });

  const text = await res.text();
  // OAuth response format differs from OA/ZBS:
  //   Success: { access_token, refresh_token, expires_in }
  //   Failure: { error: number, error_name, error_reason, error_description }
  let data: {
    access_token?: string; refresh_token?: string; expires_in?: string;
    error?: number; error_name?: string; error_description?: string;
    message?: string;
  };
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    throw new ZaloApiError(-100, `Non-JSON response from Zalo OAuth: ${text.slice(0, 200)}`, "oauth");
  }

  if (!data.access_token || !data.refresh_token) {
    const errorMsg = data.error_name ?? data.error_description ?? data.message
      ?? `Zalo OAuth refresh failed: ${text.slice(0, 200)}`;
    throw new ZaloApiError(data.error ?? -14014, errorMsg, "oauth", data);
  }

  const expiresInMs = (Number(data.expires_in) || 90000) * 1000;
  const expiresAt = new Date(Date.now() + expiresInMs);

  const newFile: TokenFile = {
    access_token:  data.access_token,
    refresh_token: data.refresh_token,
    expires_at:    expiresAt.toISOString(),
  };
  await writeTokensFile(newFile);

  cachedToken = { value: data.access_token, expiresAt };

  logger.info(SVC, "tokens refreshed", {
    oldPrefix:  oldAccessPrefix + "...",
    newPrefix:  data.access_token.slice(0, 10) + "...",
    expiresAt:  expiresAt.toISOString(),
  });
}

/**
 * Clear in-memory cache. Call this on auth failure (-201) so the next
 * getAccessToken() re-reads the JSON file (scheduler may have refreshed it).
 */
export function invalidateCache(): void {
  cachedToken = null;
}

// ── Template secrets helper ──────────────────────────────────────────────────

interface TemplateFile {
  prescription_table: string;
  prescription_short: string;
  prescription_extra: string;
  reminder:           string;
  postCheckup:        string;
}

export async function readTemplates(): Promise<TemplateFile> {
  const p = resolve(config.zalo.secretsDir, "zalo-templates.json");
  const raw = await readFile(p, "utf-8");
  return JSON.parse(raw) as TemplateFile;
}

export async function writeTemplates(templates: TemplateFile): Promise<void> {
  const p = resolve(config.zalo.secretsDir, "zalo-templates.json");
  await writeFile(p, JSON.stringify(templates, null, 2) + "\n", "utf-8");
}
