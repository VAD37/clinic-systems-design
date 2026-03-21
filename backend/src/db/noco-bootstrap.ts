/**
 * @ai-generated
 * Author intent: create a "Clinic" base in NocoDB on first boot so the operator
 * only needs to connect the Postgres datasource manually via the NocoDB UI.
 * Run once after docker compose up: npm run noco:bootstrap
 *
 * NOTE: Connecting an external Postgres integration is NOT available via the
 * NocoDB OSS API — it must be done through the UI after this script creates
 * the base.
 *
 * API versions:
 *   Auth  → V1  (only version that exposes signin)
 *   Meta  → V3  (workspaces, bases, tables)
 */

import { config } from "../shared/config.js";

const NOCO_URL   = config.nocodb.url;
const POLL_MS    = 2_000;
const TIMEOUT_MS = 60_000;
const BASE_NAME  = "Clinic";

// ── Helpers ──────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function auth(token: string) {
  return { "xc-auth": token } as const;
}

function jsonAuth(token: string) {
  return { "Content-Type": "application/json", "xc-auth": token } as const;
}

async function throwOnFail(res: Response, label: string): Promise<void> {
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${label} (${res.status}): ${body}`);
  }
}

// ── Auth (V1) ────────────────────────────────────────────────────────────────

async function waitForNocoDB(): Promise<void> {
  console.log(`[noco:bootstrap] waiting for NocoDB at ${NOCO_URL} ...`);
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${NOCO_URL}/api/v1/health`);
      if (res.ok) { console.log("[noco:bootstrap] NocoDB is up ✓"); return; }
    } catch {
      // not ready yet
    }
    await sleep(POLL_MS);
  }
  throw new Error(`NocoDB did not become healthy within ${TIMEOUT_MS / 1000}s`);
}

async function signIn(): Promise<string> {
  const res = await fetch(`${NOCO_URL}/api/v1/auth/user/signin`, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({
      email:    config.nocodb.adminEmail(),
      password: config.nocodb.adminPassword(),
    }),
  });
  await throwOnFail(res, "NocoDB sign-in failed");
  const data = (await res.json()) as { token?: string };
  if (!data.token) throw new Error("NocoDB sign-in returned no token");
  console.log("[noco:bootstrap] signed in ✓");
  return data.token;
}

// ── Meta (V3) ────────────────────────────────────────────────────────────────

async function getDefaultWorkspaceId(token: string): Promise<string> {
  const res = await fetch(`${NOCO_URL}/api/v3/meta/workspaces`, {
    headers: auth(token),
  });
  await throwOnFail(res, "Could not list workspaces");
  const data = (await res.json()) as { list?: Array<{ id: string; title: string }> };
  const ws = data.list?.[0];
  if (!ws) throw new Error("No workspaces found — is NocoDB initialised?");
  console.log(`[noco:bootstrap] workspace: ${ws.title} (${ws.id}) ✓`);
  return ws.id;
}

async function getExistingBases(
  token: string,
  workspaceId: string,
): Promise<Array<{ id: string; title: string }>> {
  const res = await fetch(
    `${NOCO_URL}/api/v3/meta/workspaces/${workspaceId}/bases`,
    { headers: auth(token) },
  );
  await throwOnFail(res, "Could not list bases");
  const data = (await res.json()) as { list?: Array<{ id: string; title: string }> };
  return data.list ?? [];
}

async function createBase(token: string, workspaceId: string): Promise<string> {
  const res = await fetch(
    `${NOCO_URL}/api/v3/meta/workspaces/${workspaceId}/bases`,
    {
      method:  "POST",
      headers: jsonAuth(token),
      body:    JSON.stringify({ title: BASE_NAME }),
    },
  );
  await throwOnFail(res, "Could not create base");
  const data = (await res.json()) as { id?: string };
  if (!data.id) throw new Error("Create base returned no id");
  return data.id;
}

async function listTables(token: string, baseId: string): Promise<string[]> {
  const res = await fetch(
    `${NOCO_URL}/api/v3/meta/bases/${baseId}/tables`,
    { headers: auth(token) },
  );
  if (!res.ok) return [];
  const data = (await res.json()) as { list?: Array<{ title: string }> };
  return (data.list ?? []).map((t) => t.title);
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  try {
    await waitForNocoDB();
    const token       = await signIn();
    const workspaceId = await getDefaultWorkspaceId(token);

    // find or create Clinic base
    const bases    = await getExistingBases(token, workspaceId);
    const existing = bases.find((b) => b.title === BASE_NAME);

    let baseId: string;
    if (existing) {
      console.log(`[noco:bootstrap] "${BASE_NAME}" base already exists — skipping creation`);
      baseId = existing.id;
    } else {
      console.log(`[noco:bootstrap] creating "${BASE_NAME}" base...`);
      baseId = await createBase(token, workspaceId);
      console.log(`[noco:bootstrap] "${BASE_NAME}" base created ✓  (id: ${baseId})`);
    }

    // list tables discovered
    const tables = await listTables(token, baseId);
    if (tables.length > 0) {
      console.log(`\n[noco:bootstrap] Tables visible in NocoDB (${tables.length}):`);
      for (const t of tables) console.log("  ✓", t);
    } else {
      console.log("\n[noco:bootstrap] No tables yet.");
      console.log("  → Connect the Postgres datasource manually in the NocoDB UI:");
      console.log(`    1. Open ${NOCO_URL} → "${BASE_NAME}" base`);
      console.log("    2. Base Settings → Data Sources → + New Data Source");
      console.log(`    3. Host: ${config.db.host}, Port: ${config.db.port}, DB: ${config.db.name}`);
      console.log("    4. Run db:init first if clinic tables don't exist yet.");
    }

    console.log(`\n[noco:bootstrap] Done. Open ${NOCO_URL} and log in to verify.\n`);
  } catch (err: unknown) {
    console.error("[noco:bootstrap] failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

main();