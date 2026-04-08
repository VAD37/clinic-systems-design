// ============================================================================
// API calls for appointment submission.
// Configure the endpoints via .env (Vite env vars):
//   VITE_GOOGLE_SHEET_URL  — Google Apps Script Web App URL (POST)
//   VITE_BACKEND_URL       — Internal backend base URL
// ============================================================================

import { getAccessToken } from 'zmp-sdk';
import type { ClinicConfig } from './schedule';
import { DEFAULT_CLINIC_CONFIG } from './schedule';

const GOOGLE_SHEET_URL = import.meta.env.VITE_GOOGLE_SHEET_URL as string;
const BACKEND_URL = import.meta.env.VITE_BACKEND_URL as string;

/** Min ms to show the pending animation even if the server responds instantly. */
const MIN_PENDING_MS = 2_500;

/** Max ms to wait for both API calls before resolving anyway (optimistic UX). */
const SUBMIT_TIMEOUT_MS = 10_000;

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

export interface AppointmentPayload {
  name: string;
  symptoms: string;
  date: string;   // ISO date string, e.g. "2026-04-15"
  time: string;   // e.g. "09:30"
  phone?: string;
  address?: string;
  additionalHelp?: string;
}

/** POST appointment data to the Google Apps Script sheet webhook. */
async function postToGoogleSheet(payload: AppointmentPayload): Promise<void> {
  const res = await fetch(GOOGLE_SHEET_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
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
  const res = await fetch(`${BACKEND_URL}/api/v1/appointments`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Backend responded ${res.status}`);
}

/**
 * Submit an appointment to both Google Sheets and the backend in parallel.
 *
 * Always resolves — if both calls succeed within 10 s it resolves normally;
 * if either is slow or fails (404, network down) it still resolves after the
 * timeout so the user always sees the success screen (optimistic UX).
 * Google Sheets is expected to always succeed and acts as the ground-truth log.
 */
export async function submitAppointment(payload: AppointmentPayload): Promise<void> {
  // Fetch the Zalo access token before starting timers so it doesn't eat into
  // the minimum pending display time.
  const accessToken = await getZaloAccessToken();

  const minDelay = new Promise<void>((resolve) =>
    setTimeout(resolve, MIN_PENDING_MS)
  );
  const timeout = new Promise<void>((resolve) =>
    setTimeout(resolve, SUBMIT_TIMEOUT_MS)
  );

  try {
    // Wait for BOTH: minimum animation time AND the actual API calls (or timeout)
    await Promise.all([
      minDelay,
      Promise.race([
        Promise.all([postToGoogleSheet(payload), postToBackend(payload, accessToken)]),
        timeout,
      ]),
    ]);
  } catch {
    // One or both API calls errored — resolve optimistically after min delay.
    // Google Sheets already received the data; backend can reconcile later.
    await minDelay;
  }
}

// ── Clinic config ─────────────────────────────────────────────────────────────

/** Max ms to wait for the clinic-config endpoint before falling back to defaults. */
const CONFIG_TIMEOUT_MS = 5_000;

/**
 * Fetch clinic config (working hours + override schedule) from the backend.
 * Falls back to DEFAULT_CLINIC_CONFIG silently on any network error or timeout,
 * so the booking form always works even when the server is unreachable.
 */
export async function fetchClinicConfig(): Promise<ClinicConfig> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CONFIG_TIMEOUT_MS);
    const res = await fetch(`${BACKEND_URL}/clinic-config`, { signal: controller.signal });
    clearTimeout(timeout);
    if (!res.ok) throw new Error(`clinic-config: ${res.status}`);
    return (await res.json()) as ClinicConfig;
  } catch {
    return DEFAULT_CLINIC_CONFIG;
  }
}
