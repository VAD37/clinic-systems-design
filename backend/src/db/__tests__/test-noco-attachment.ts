/**
 * test-noco-attachment.ts — Probe NocoDB's /storage/upload API.
 *
 * Uploads shared/__tests__/test.jpg to NocoDB storage, logs the full returned
 * JSON, then writes it as the profile_photo attachment on the test patient
 * (BN260225002) so you can validate how NocoDB renders it in the UI.
 *
 * Run: npm run test:noco:attachment
 *
 * After running:
 *   1. Open NocoDB → Main → clients → find BN260225002
 *   2. Check if profile_photo renders as an inline image
 *   3. If not, adjust the attachment object fields in updateProfilePhoto()
 */

import fs from "fs";
import path from "path";
import { config } from "../../shared/config.js";

const NOCO_URL = config.nocodb.url;
const TIMEOUT = 10_000;
// Use "Test" base (clinic_test DB) + seed patient — never target Main/live DB in tests
const TEST_BASE_NAME    = "Test";
const TEST_PATIENT_CODE = "BN990101001";  // seed patient from db/seed/data.ts
const TEST_IMAGE_PATH = path.resolve(
  __dirname,
  "../../shared/__tests__/test.jpg",
);

// ── Helpers ───────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`);
    return JSON.parse(text) as T;
  } finally {
    clearTimeout(timer);
  }
}

function authHeaders(token: string): Record<string, string> {
  return { "xc-auth": token, "Content-Type": "application/json" };
}

// ── Auth ──────────────────────────────────────────────────────────────────────

async function signIn(): Promise<string> {
  const data = await fetchJson<{ token?: string }>(`${NOCO_URL}/api/v1/auth/user/signin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: config.nocodb.adminEmail(),
      password: config.nocodb.adminPassword(),
    }),
  });
  if (!data.token) throw new Error("Sign-in returned no token");
  console.log("[noco:attachment-test] signed in ✓");
  return data.token;
}

// ── Base discovery ────────────────────────────────────────────────────────────

interface WorkspaceItem { id: string; title: string }
interface BaseItem      { id: string; title: string }
interface TableItem     { id: string; title: string }

async function getTestBaseId(token: string): Promise<string> {
  const wsData = await fetchJson<{ list?: WorkspaceItem[] }>(
    `${NOCO_URL}/api/v3/meta/workspaces`,
    { headers: authHeaders(token) },
  );
  const workspace = wsData.list?.[0];
  if (!workspace) throw new Error("No workspaces found");

  const baseData = await fetchJson<{ list?: BaseItem[] }>(
    `${NOCO_URL}/api/v3/meta/workspaces/${workspace.id}/bases`,
    { headers: authHeaders(token) },
  );
  const testBase = (baseData.list ?? []).find(
    (b) => b.title.trim().toLowerCase() === TEST_BASE_NAME.toLowerCase(),
  );
  if (!testBase) throw new Error(`Base "${TEST_BASE_NAME}" not found — run noco:bootstrap first`);
  console.log(`[noco:attachment-test] using base "${testBase.title}" (${testBase.id})`);
  return testBase.id;
}

async function getClientsTableId(token: string, baseId: string): Promise<string> {
  const data = await fetchJson<{ list?: TableItem[] }>(
    `${NOCO_URL}/api/v2/meta/bases/${baseId}/tables`,
    { headers: authHeaders(token) },
  );
  const table = (data.list ?? []).find(
    (t) => t.title.trim().toLowerCase() === "clients",
  );
  if (!table) throw new Error('"clients" table not found in Main base');
  console.log(`[noco:attachment-test] clients table id: ${table.id}`);
  return table.id;
}

// ── Upload ────────────────────────────────────────────────────────────────────

async function uploadTestImage(token: string): Promise<unknown[]> {
  if (!fs.existsSync(TEST_IMAGE_PATH)) {
    throw new Error(`test.jpg not found at ${TEST_IMAGE_PATH}`);
  }

  const fileBuffer = fs.readFileSync(TEST_IMAGE_PATH);
  const blob = new Blob([fileBuffer], { type: "image/jpeg" });
  const form = new FormData();
  form.append("files", blob, "test.jpg");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  let attachments: unknown[];
  try {
    const res = await fetch(`${NOCO_URL}/api/v2/storage/upload?path=patient-profiles`, {
      method: "POST",
      headers: { "xc-auth": token },   // no Content-Type — let browser set multipart boundary
      body: form,
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Upload HTTP ${res.status}: ${text.slice(0, 500)}`);
    attachments = JSON.parse(text) as unknown[];
  } finally {
    clearTimeout(timer);
  }

  console.log("\n[noco:attachment-test] ── UPLOAD RESPONSE ──────────────────────────");
  console.log(JSON.stringify(attachments, null, 2));
  console.log("[noco:attachment-test] ─────────────────────────────────────────────\n");

  return attachments;
}

// ── Record update ─────────────────────────────────────────────────────────────

interface RecordRow { Id: number; patient_code: string; [key: string]: unknown }

async function updateProfilePhoto(
  token: string,
  tableId: string,
  attachments: unknown[],
): Promise<void> {
  // Find test patient row
  const data = await fetchJson<{ list?: RecordRow[] }>(
    `${NOCO_URL}/api/v2/tables/${tableId}/records?where=(patient_code,eq,${TEST_PATIENT_CODE})&limit=1`,
    { headers: authHeaders(token) },
  );
  const row = data.list?.[0];
  if (!row) {
    console.warn(`[noco:attachment-test] patient ${TEST_PATIENT_CODE} not found in clients table — skipping record update`);
    return;
  }

  console.log(`[noco:attachment-test] found row Id=${row.Id} for ${TEST_PATIENT_CODE}`);

  // PATCH the profile_photo field with the full attachment array returned from upload
  await fetchJson<unknown>(
    `${NOCO_URL}/api/v2/tables/${tableId}/records`,
    {
      method: "PATCH",
      headers: authHeaders(token),
      body: JSON.stringify({ Id: row.Id, profile_photo: attachments }),
    },
  );

  console.log(`[noco:attachment-test] profile_photo set on ${TEST_PATIENT_CODE} ✓`);
  console.log(`[noco:attachment-test] open NocoDB → Main → clients → find ${TEST_PATIENT_CODE} to validate`);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`[noco:attachment-test] NocoDB: ${NOCO_URL}`);
  console.log(`[noco:attachment-test] image:  ${TEST_IMAGE_PATH}`);

  const token   = await signIn();
  const baseId  = await getTestBaseId(token);
  const tableId = await getClientsTableId(token, baseId);

  const attachments = await uploadTestImage(token);
  await updateProfilePhoto(token, tableId, attachments);

  console.log("\n[noco:attachment-test] done. Check NocoDB UI to validate attachment rendering.");
}

main().catch((err) => {
  console.error("[noco:attachment-test] FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});
