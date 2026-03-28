/**
 * noco-sync.ts — Sync NocoDB metadata after schema changes.
 *
 * Calls the NocoDB meta-diff API to detect and apply any schema changes
 * (new tables, columns, etc.) so they appear in the NocoDB UI.
 *
 * Works by:
 *   1. Sign in → get auth token
 *   2. Walk workspace → bases → find base with a Postgres source
 *   3. GET  meta-diff (detect changes)
 *   4. POST meta-diff (apply sync)
 *
 * Designed to be called automatically after `db:init`, and also
 * runnable standalone: npm run noco:sync
 *
 * Fails gracefully: if NocoDB is unreachable or has no Postgres base configured,
 * it prints a warning and exits 0 (does not block db:init).
 */

import { config } from "../shared/config.js";

const NOCO_URL  = config.nocodb.url;
const TIMEOUT   = 8_000;

// ── Helpers ──────────────────────────────────────────────────────────────────

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text) as T;
  } finally {
    clearTimeout(t);
  }
}

function headers(token: string): Record<string, string> {
  return { "xc-auth": token, "Content-Type": "application/json" };
}

// ── Auth ──────────────────────────────────────────────────────────────────────

async function signIn(): Promise<string> {
  const data = await fetchJson<{ token?: string }>(`${NOCO_URL}/api/v1/auth/user/signin`, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({
      email:    config.nocodb.adminEmail(),
      password: config.nocodb.adminPassword(),
    }),
  });
  if (!data.token) throw new Error("Sign-in returned no token");
  return data.token;
}

// ── Workspace → Base discovery ────────────────────────────────────────────────

interface WorkspaceItem { id: string; title: string }
interface BaseItem      { id: string; title: string; sources?: { id: string; type: string }[] }

async function findAllPgBases(token: string): Promise<{ id: string; title: string }[]> {
  const ws = await fetchJson<{ list?: WorkspaceItem[] }>(
    `${NOCO_URL}/api/v3/meta/workspaces`,
    { headers: headers(token) },
  );

  const found: { id: string; title: string }[] = [];

  for (const w of ws.list ?? []) {
    const bases = await fetchJson<{ list?: BaseItem[] }>(
      `${NOCO_URL}/api/v3/meta/workspaces/${w.id}/bases`,
      { headers: headers(token) },
    );
    for (const b of bases.list ?? []) {
      const hasPg = (b.sources ?? []).some((s) => s.type === "pg");
      if (hasPg) found.push({ id: b.id, title: b.title });
    }
  }

  return found;
}

// ── Sync ──────────────────────────────────────────────────────────────────────

async function syncBase(token: string, baseId: string): Promise<void> {
  // Step 1: detect diff (starts a background job)
  await fetchJson<{ id: string }>(
    `${NOCO_URL}/api/v1/db/meta/projects/${baseId}/meta-diff`,
    { headers: headers(token) },
  );

  // Step 2: apply sync
  await fetchJson<{ id: string }>(
    `${NOCO_URL}/api/v1/db/meta/projects/${baseId}/meta-diff`,
    { method: "POST", headers: headers(token), body: "{}" },
  );
}

// ── Main ──────────────────────────────────────────────────────────────────────

export async function nocoSync(): Promise<void> {
  console.log("[noco:sync] checking NocoDB availability...");

  // Graceful health check — if NocoDB is down, skip silently
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 3_000);
    const res = await fetch(`${NOCO_URL}/api/v1/health`, { signal: controller.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`health ${res.status}`);
  } catch {
    console.log("[noco:sync] NocoDB not reachable — skipping sync (run `make noco-sync` later)");
    return;
  }

  try {
    const token = await signIn();
    const bases = await findAllPgBases(token);

    if (bases.length === 0) {
      console.log("[noco:sync] No Postgres-connected base found in NocoDB — skipping.");
      console.log("  → Connect Postgres in the NocoDB UI first (Base Settings → Data Sources)");
      return;
    }

    for (const base of bases) {
      await syncBase(token, base.id);
      console.log(`[noco:sync] sync applied to base ${base.id} (${base.title}) ✓`);
    }
  } catch (err: unknown) {
    // Non-fatal — db:init should still succeed
    console.warn("[noco:sync] sync failed (non-fatal):", err instanceof Error ? err.message : err);
  }
}

// ── CLI entrypoint ────────────────────────────────────────────────────────────

const argv1 = process.argv[1]?.replace(/\\/g, "/");
if (argv1?.endsWith("db/noco-sync.ts") || argv1?.endsWith("db/noco-sync.js")) {
  nocoSync().catch((err) => {
    console.error("[noco:sync] fatal:", err);
    process.exit(1);
  });
}
