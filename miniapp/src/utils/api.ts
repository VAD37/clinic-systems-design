// ============================================================================
// API calls for appointment submission.
// Configure the endpoints via .env (Vite env vars):
//   VITE_GOOGLE_SHEET_URL  — Google Apps Script Web App URL (POST)
//   VITE_BACKEND_URL       — Internal backend base URL
// ============================================================================

import { getAccessToken } from 'zmp-sdk';
import { getUserInfo } from 'zmp-sdk/apis';
import type { ClinicConfig } from './schedule';
import { DEFAULT_CLINIC_CONFIG } from './schedule';
import {
  AppointmentPayload,
  BACKEND_ENDPOINTS,
  MiniAppPhoneResolveResponse,
  toClinicConfigOrDefault,
} from './api-contract';
const GOOGLE_SHEET_URL = import.meta.env.VITE_GOOGLE_SHEET_URL as string;

const BACKEND_URL = import.meta.env.VITE_BACKEND_URL as string;

/** Min ms to show the pending animation even if the server responds instantly. */
const MIN_PENDING_MS = 2_500;

/** Max ms to wait for each submission call before marking that call as failed. */
const SUBMIT_TIMEOUT_MS = 20_000;

async function settleWithTimeout(task: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutTask = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error('timeout')), timeoutMs);
  });

  try {
    await Promise.race([task, timeoutTask]);
    return true;
  } catch {
    return false;
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

/**
 * Fetch the current user's Zalo access token from the SDK.
 * The token is short-lived and should be fetched fresh on each submission.
 */
async function getZaloAccessToken(): Promise<string | null> {
  try {
    const token = await getAccessToken();
    return token ?? null;
  } catch {
    return null;
  }
}

/**
 * Notify the backend that the user opened the app.
 * Server upserts the Zalo profile into zalo_contacts — fire and forget.
 * Two tokens involved: access token (auth) is all this endpoint needs.
 */
export async function trackUser(): Promise<void> {
  try {
    const accessToken = await getZaloAccessToken();
    if (!accessToken) return;

    await fetch(`${BACKEND_URL}${BACKEND_ENDPOINTS.zaloUser}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify({}),
    });
  } catch {
    // Non-critical — server will re-track on the next authenticated request
  }
}

/**
 * Resolve a Zalo phone number via the backend.
 * Requires two separate tokens:
 *   - access token (from getAccessToken) → Authorization header, proves identity
 *   - phone token (from getPhoneNumber)  → body.token, one-time grant for phone lookup
 * Also sends userId from getUserInfo as a cross-check when available.
 * Returns null on any failure so callers can fall back to manual input.
 */
export async function resolvePhoneNumber(phoneToken?: string): Promise<string | null> {
  try {
    const accessToken = await getZaloAccessToken();
    if (!accessToken) return null;

    // Best-effort: include userId as cross-check without blocking on permission
    let userId: string | undefined;
    try {
      const { userInfo } = await getUserInfo({ autoRequestPermission: false, avatarType: 'normal' });
      userId = userInfo?.id ?? undefined;
    } catch {
      // Permission not yet granted — omit userId
    }

    const body: { token?: string; userId?: string } = {};
    if (phoneToken) body.token = phoneToken;
    if (userId) body.userId = userId;

    const res = await fetch(`${BACKEND_URL}${BACKEND_ENDPOINTS.zaloPhone}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;

    const json = await res.json() as MiniAppPhoneResolveResponse;
    return json.data.phone;
  } catch {
    return null;
  }
}

/** POST appointment data to the Google Apps Script sheet webhook. */
async function postToGoogleSheet(payload: AppointmentPayload): Promise<void> {
  const res = await fetch(GOOGLE_SHEET_URL, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Google Sheet responded ${res.status}`);
}

/** POST appointment data to the internal backend with Zalo token auth. */
async function postToBackend(payload: AppointmentPayload, accessToken: string | null): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }
  const res = await fetch(`${BACKEND_URL}${BACKEND_ENDPOINTS.appointments}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Backend responded ${res.status}`);
}

/**
 * Submit an appointment to both Google Sheets and the backend in parallel.
 *
 * Partial success counts as success.
 * Throws only when BOTH calls fail (error/timeout), so the UI can show
 * a dedicated support flow instead of retry.
 */
export async function submitAppointment(payload: AppointmentPayload): Promise<void> {
  const accessToken = await getZaloAccessToken();

  const minDelay = new Promise<void>((resolve) =>
    setTimeout(resolve, MIN_PENDING_MS)
  );

  const [sheetOk, backendOk] = await Promise.all([
    settleWithTimeout(postToGoogleSheet(payload), SUBMIT_TIMEOUT_MS),
    settleWithTimeout(postToBackend(payload, accessToken), SUBMIT_TIMEOUT_MS),
  ]);

  await minDelay;

  if (!sheetOk && !backendOk) {
    throw new Error('Appointment submission failed on both destinations');
  }
}

// ── Clinic config ─────────────────────────────────────────────────────────────

/** Max ms to wait for the clinic-hours endpoint before falling back to defaults. */
const CONFIG_TIMEOUT_MS = 5_000;

/**
 * Fetch clinic config (working hours + override schedule) from the backend.
 * Falls back to DEFAULT_CLINIC_CONFIG silently on any network error, timeout,
 * or corrupted response, so the booking form always works.
 */
export async function fetchClinicConfig(): Promise<ClinicConfig> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CONFIG_TIMEOUT_MS);
    const res = await fetch(`${BACKEND_URL}${BACKEND_ENDPOINTS.clinicHours}`, {
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!res.ok) throw new Error(`clinic/hours: ${res.status}`);
    return toClinicConfigOrDefault(await res.json(), DEFAULT_CLINIC_CONFIG);
  } catch {
    return DEFAULT_CLINIC_CONFIG;
  }
}
