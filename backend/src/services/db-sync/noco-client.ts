/**
 * noco-client.ts — NocoDB upload helper for db-sync.
 *
 * Provides uploadPatientPhoto() which uploads a thumbnail buffer to NocoDB's
 * /storage/upload API and returns the full attachment array to store in
 * clients.profile_photo.
 *
 * Token is obtained lazily on first use and reused for the process lifetime
 * (NocoDB JWT lasts ~10 hours — safe for a single migration/refresh run).
 */

import { config } from "../../shared/config";
import { logger } from "../../shared/logger";

const SVC     = "db-sync/noco-client";
const TIMEOUT = 15_000;

let _token: string | null = null;

// ── Auth ──────────────────────────────────────────────────────────────────────

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
    return JSON.parse(text) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function signIn(): Promise<string> {
  const data = await fetchJson<{ token?: string }>(
    `${config.nocodb.url}/api/v1/auth/user/signin`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email:    config.nocodb.adminEmail(),
        password: config.nocodb.adminPassword(),
      }),
    },
  );
  if (!data.token) throw new Error("NocoDB sign-in returned no token");
  return data.token;
}

async function getToken(): Promise<string> {
  if (!_token) {
    _token = await signIn();
    logger.info(SVC, "signed in to NocoDB ✓");
  }
  return _token;
}

// ── Upload ────────────────────────────────────────────────────────────────────

/**
 * Upload a thumbnail buffer to NocoDB storage.
 * Returns the full attachment array returned by NocoDB — store this directly
 * in clients.profile_photo as JSON.stringify(result).
 *
 * Throws on failure — caller should catch and treat as non-fatal.
 */
export async function uploadPatientPhoto(
  buffer: Buffer,
  filename: string,
): Promise<unknown[]> {
  const token = await getToken();

  const blob = new Blob([new Uint8Array(buffer)], { type: "image/jpeg" });
  const form = new FormData();
  form.append("files", blob, filename);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const res = await fetch(
      `${config.nocodb.url}/api/v2/storage/upload?path=patient-photos`,
      {
        method:  "POST",
        headers: { "xc-auth": token },
        body:    form,
        signal:  controller.signal,
      },
    );
    const text = await res.text();
    if (!res.ok) {
      // Token may have expired — clear it so next call re-authenticates
      if (res.status === 401) _token = null;
      throw new Error(`NocoDB upload HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    return JSON.parse(text) as unknown[];
  } finally {
    clearTimeout(timer);
  }
}
