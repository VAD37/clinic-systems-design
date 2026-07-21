/**
 * shared/zalo/auth.ts — Zalo OA access token management.
 *
 * Token lifecycle:
 *   - Access token:  25 hours validity
 *   - Refresh token: 3 months, single-use (each refresh returns a new pair)
 *
 * Architecture — read/write split:
 *   - getAccessToken() is a pure reader. It never triggers OAuth refresh.
 *     Cache-first, then re-read the JSON file if cache is missing or expired.
 *     If the file itself is past expiry, it throws — the scheduler is down
 *     and an operator needs to page.
 *   - refreshTokens() is the only writer. It is guarded by
 *     config.zalo.canRefreshTokens (ZALO_CAN_REFRESH_TOKENS=true). Set on
 *     backend-scheduler only. Other containers calling refreshTokens() get
 *     a thrown error before the HTTP request — critical because the
 *     refresh_token is single-use on Zalo's side, and a failed write after
 *     a successful OAuth call would permanently burn it.
 *   - Refresh is triggered only from three places, all in backend-scheduler:
 *     (a) startup (index-scheduler.ts), (b) cron every 4h, (c) stale-job
 *     recovery after server downtime.
 *
 * Token storage: .secrets/zalo-tokens.json (file-based, not DB).
 * Writes are atomic: temp file + rename.
 */

import { readFile, writeFile, rename, unlink } from "node:fs/promises";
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

// ── File helpers ─────────────────────────────────────────────────────────────

function tokensPath(): string {
  return resolve(config.zalo.secretsDir, "zalo-tokens.json");
}

async function readTokensFile(): Promise<TokenFile> {
  let raw: string;
  try {
    raw = await readFile(tokensPath(), "utf-8");
  } catch (err) {
    // Missing/unreadable token file — e.g. the first boot after a host migration,
    // before backend-scheduler has written it. Surface a typed, RETRYABLE auth
    // error (category "auth") instead of a raw Node ENOENT so callers on the send
    // path retry on the next drain tick rather than terminally failing the event.
    const reason = err instanceof Error ? err.message : String(err);
    throw new ZaloApiError(
      -216,
      `Zalo token file missing or unreadable at ${tokensPath()} — ` +
        `backend-scheduler writes it on boot and every 4h. (${reason})`,
      "oa",
    );
  }
  try {
    return JSON.parse(raw) as TokenFile;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new ZaloApiError(-216, `Zalo token file at ${tokensPath()} is not valid JSON: ${reason}`, "oa");
  }
}

/**
 * Atomic write: serialize to a per-pid temp file, then rename over the target.
 * POSIX rename is atomic within the same filesystem — a crash mid-write cannot
 * leave the real file truncated. Critical because refresh_tokens are single-use:
 * a torn write after a successful OAuth call would brick authentication.
 */
async function writeTokensFile(tokens: TokenFile): Promise<void> {
  const path = tokensPath();
  const tmp  = `${path}.tmp.${process.pid}`;
  try {
    await writeFile(tmp, JSON.stringify(tokens, null, 2) + "\n", "utf-8");
    await rename(tmp, path);
  } catch (err) {
    try { await unlink(tmp); } catch { /* ignore cleanup failure */ }
    throw err;
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Get a valid OA access token. Pure reader — never triggers OAuth refresh.
 *
 * Flow:
 *   1. Cached and not yet expired → return.
 *   2. Cache missing or expired → re-read the file. The scheduler writes
 *      a new pair to this file every 4h, so a re-read picks up the rotation.
 *   3. File is also past expiry → throw. The scheduler is down or its refresh
 *      is failing; callers propagate and an operator is paged via the
 *      /health/zalo-token probe.
 *
 * On auth error (-201 / -124), callers invoke invalidateCache() then retry —
 * see shared/zalo/client.ts.
 */
export async function getAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt.getTime() > Date.now()) {
    return cachedToken.value;
  }

  // Cache missing or expired — re-read the file. Writer may have rotated.
  cachedToken = null;
  const file = await readTokensFile();
  if (!file.access_token) {
    throw new ZaloApiError(
      -216,
      "No access token in .secrets/zalo-tokens.json — paste tokens from Zalo API Explorer",
      "oa",
    );
  }

  const expiresAt = file.expires_at ? new Date(file.expires_at) : new Date(0);
  if (expiresAt.getTime() <= Date.now()) {
    throw new ZaloApiError(
      -216,
      `Zalo access token expired at ${file.expires_at}. ` +
        `backend-scheduler owns refresh — check its logs and scheduler_run_log.`,
      "oa",
    );
  }

  cachedToken = { value: file.access_token, expiresAt };
  return cachedToken.value;
}

/**
 * Refresh access token using the refresh token.
 * Writes new token pair to JSON file (atomic) and updates in-memory cache.
 *
 * Guarded by config.zalo.canRefreshTokens — only the scheduler container should
 * set ZALO_CAN_REFRESH_TOKENS=true. If a non-writer process calls this, it
 * throws before the HTTP call so the single-use refresh_token isn't burnt on
 * a refresh that can't be persisted.
 */
export async function refreshTokens(): Promise<void> {
  if (!config.zalo.canRefreshTokens) {
    throw new ZaloApiError(
      -14014,
      "Refused to refresh Zalo tokens: this process is not the designated writer. " +
        "Set ZALO_CAN_REFRESH_TOKENS=true on the backend-scheduler container only.",
      "oauth",
    );
  }

  const file = await readTokensFile();
  if (!file.refresh_token) {
    throw new ZaloApiError(
      -14014,
      "No refresh token in .secrets/zalo-tokens.json — paste tokens from Zalo API Explorer",
      "oauth",
    );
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

/**
 * Read the current token expiry without triggering refresh.
 * Used by the scheduler's /health/zalo-token probe.
 * Returns null if the file is missing or malformed.
 */
export async function getTokenExpiry(): Promise<Date | null> {
  try {
    const file = await readTokensFile();
    return file.expires_at ? new Date(file.expires_at) : null;
  } catch {
    return null;
  }
}
