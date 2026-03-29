/**
 * noco-sync.ts — Sync NocoDB metadata after schema changes.
 *
 * Calls the NocoDB meta-diff API to detect and apply any schema changes
 * (new tables, columns, etc.) so they appear in the NocoDB UI.
 *
 * Works by:
 *   1. Sign in → get auth token
 *   2. Reuse the default workspace
 *   3. Find existing base "Main"
 *   4. GET  meta-diff (detect changes)
 *   5. POST meta-diff (apply sync)
 *
 * All API calls use IDs only, not workspace/base/source names.
 *
 * Designed to be called automatically after `db:init`, and also
 * runnable standalone: npm run noco:sync
 */

import { config } from "../shared/config.js";

const NOCO_URL = config.nocodb.url;
const TIMEOUT = 8_000;
const BASE_NAME = "Main";

interface WorkspaceItem {
  id: string;
  title: string;
}

interface BaseSourceSummary {
  id: string;
  title: string;
  type: string;
  is_schema_readonly?: boolean;
  is_data_readonly?: boolean;
}

interface BaseItem {
  id: string;
  title: string;
  workspace_id?: string;
  sources?: BaseSourceSummary[];
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
    return JSON.parse(text) as T;
  } finally {
    clearTimeout(t);
  }
}

function headers(token: string): Record<string, string> {
  return { "xc-auth": token, "Content-Type": "application/json" };
}

export function findBaseByTitle(bases: BaseItem[], title: string): BaseItem | null {
  const normalizedTitle = title.trim().toLowerCase();
  return bases.find((base) => base.title.trim().toLowerCase() === normalizedTitle) ?? null;
}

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
  return data.token;
}

async function listWorkspaces(token: string): Promise<WorkspaceItem[]> {
  const ws = await fetchJson<{ list?: WorkspaceItem[] }>(
    `${NOCO_URL}/api/v3/meta/workspaces`,
    { headers: headers(token) },
  );
  return ws.list ?? [];
}

async function getDefaultWorkspace(token: string): Promise<WorkspaceItem> {
  const workspaces = await listWorkspaces(token);

  if (workspaces.length > 0) {
    console.log(`[noco:sync] found ${workspaces.length} workspace(s) in NocoDB.`);
  } else {
    console.log("[noco:sync] no workspaces returned by NocoDB.");
  }

  const workspace = workspaces[0];
  if (!workspace) {
    throw new Error("No workspaces found — is NocoDB initialised?");
  }

  console.log(`[noco:sync] using default workspace \"${workspace.title}\" (${workspace.id})`);
  return workspace;
}

async function listBases(token: string, workspaceId: string): Promise<BaseItem[]> {
  const bases = await fetchJson<{ list?: BaseItem[] }>(
    `${NOCO_URL}/api/v3/meta/workspaces/${workspaceId}/bases`,
    { headers: headers(token) },
  );
  return bases.list ?? [];
}

async function getConfiguredBase(token: string, workspace: WorkspaceItem): Promise<BaseItem | null> {
  const bases = await listBases(token, workspace.id);

  if (bases.length > 0) {
    console.log(`[noco:sync] bases in workspace \"${workspace.title}\" (${bases.length}):`);
    for (const base of bases) {
      const sourceTypes = [...new Set((base.sources ?? []).map((source) => source.type))];
      const summary = sourceTypes.length > 0 ? sourceTypes.join(", ") : "no sources";
      console.log(`  - ${base.title} (${base.id}) [${summary}]`);
    }
  } else {
    console.log(`[noco:sync] workspace \"${workspace.title}\" has no bases yet.`);
  }

  const existing = findBaseByTitle(bases, BASE_NAME);
  if (existing) {
    console.log(`[noco:sync] using existing base \"${existing.title}\" (${existing.id})`);
    return existing;
  }

  console.log(
    `[noco:sync] base "${BASE_NAME}" not found. Run noco-bootstrap first to create base and connectors.`,
  );
  return null;
}

async function syncBase(token: string, baseId: string): Promise<void> {
  await fetchJson<{ id: string }>(
    `${NOCO_URL}/api/v1/db/meta/projects/${baseId}/meta-diff`,
    { headers: headers(token) },
  );

  await fetchJson<{ id: string }>(
    `${NOCO_URL}/api/v1/db/meta/projects/${baseId}/meta-diff`,
    { method: "POST", headers: headers(token), body: "{}" },
  );
}

export async function nocoSync(): Promise<void> {
  console.log("[noco:sync] checking NocoDB availability...");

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
    const workspace = await getDefaultWorkspace(token);
    const base = await getConfiguredBase(token, workspace);

    if (!base) {
      return;
    }

    await syncBase(token, base.id);
    console.log(`[noco:sync] sync applied to base ${base.id} (${base.title}) ✓`);
  } catch (err: unknown) {
    console.warn("[noco:sync] sync failed (non-fatal):", err instanceof Error ? err.message : err);
  }
}

const argv1 = process.argv[1]?.replace(/\\/g, "/");
if (argv1?.endsWith("db/noco-sync.ts") || argv1?.endsWith("db/noco-sync.js")) {
  nocoSync().catch((err) => {
    console.error("[noco:sync] fatal:", err);
    process.exit(1);
  });
}
