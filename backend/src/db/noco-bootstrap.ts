/**
 * noco-bootstrap.ts — idempotent NocoDB + Postgres bootstrap.
 *
 * Responsibilities:
 *   1. Ensure Postgres databases exist: DB_NAME and DB_NAME + "_test"
 *   2. Reuse default workspace
 *   3. Find or create base "Main" with DB_NAME source only
 *   4. Find or create base "Test" with DB_NAME + "_test" source only
 *
 * This script does not run metadata sync. Use noco-sync for schema refresh.
 */

import { Client } from "pg";
import { config } from "../shared/config.js";

const NOCO_URL = config.nocodb.url;
const MAIN_BASE_NAME = "Main";
const TEST_BASE_NAME = "Test";
const PRIMARY_DB_NAME = config.db.name;
const TEST_DB_NAME = `${config.db.name}_test`;
const TIMEOUT = 8_000;
const POLL_MS = 2_000;
const SOURCE_POLL_TIMEOUT_MS = 30_000;

interface WorkspaceItem {
  id: string;
  title: string;
}

interface BaseItem {
  id: string;
  title: string;
}

interface SourceItem {
  id: string;
  alias: string | null;
  type: string;
  enabled: boolean;
  deleted: boolean;
  is_local: boolean;
  fk_integration_id?: string | null;
}

interface IntegrationItem {
  id: string;
  config?: {
    connection?: {
      database?: string;
    };
  };
}

interface SourceCreateBody {
  alias: string;
  type: "pg";
  config: {
    client: "pg";
    searchPath: string[];
    connection: {
      host: string;
      port: number;
      user: string;
      password: string;
      database: string;
    };
  };
  enabled: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function headers(token: string): Record<string, string> {
  return { "xc-auth": token, "Content-Type": "application/json" };
}

function resolveNocoDbHost(dbHost: string): string {
  return dbHost === "localhost" || dbHost === "127.0.0.1" ? "db" : dbHost;
}

function findByTitle<T extends { title: string }>(items: T[], title: string): T | null {
  const normalized = title.trim().toLowerCase();
  return items.find((item) => item.title.trim().toLowerCase() === normalized) ?? null;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 400)}`);
    return (text ? JSON.parse(text) : {}) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForNoco(): Promise<void> {
  const deadline = Date.now() + SOURCE_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${NOCO_URL}/api/v1/health`);
      if (res.ok) {
        console.log("[noco:bootstrap] NocoDB is up ✓");
        return;
      }
    } catch {
      // not ready yet
    }
    await sleep(POLL_MS);
  }

  throw new Error("NocoDB is not reachable within timeout");
}

async function ensureDatabaseExists(databaseName: string): Promise<void> {
  const admin = new Client({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password(),
    database: "postgres",
  });

  await admin.connect();
  try {
    const exists = await admin.query<{ exists: number }>(
      "SELECT 1 AS exists FROM pg_database WHERE datname = $1",
      [databaseName],
    );

    if (exists.rowCount && exists.rowCount > 0) {
      console.log(`[noco:bootstrap] database \"${databaseName}\" already exists`);
      return;
    }

    await admin.query(`CREATE DATABASE ${quoteIdent(databaseName)}`);
    console.log(`[noco:bootstrap] database \"${databaseName}\" created ✓`);
  } finally {
    await admin.end();
  }
}

async function signIn(): Promise<string> {
  const result = await fetchJson<{ token?: string }>(`${NOCO_URL}/api/v1/auth/user/signin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: config.nocodb.adminEmail(),
      password: config.nocodb.adminPassword(),
    }),
  });

  if (!result.token) {
    throw new Error("NocoDB sign-in returned no token");
  }

  return result.token;
}

async function listWorkspaces(token: string): Promise<WorkspaceItem[]> {
  const data = await fetchJson<{ list?: WorkspaceItem[] }>(`${NOCO_URL}/api/v3/meta/workspaces`, {
    headers: headers(token),
  });
  return data.list ?? [];
}

async function getDefaultWorkspace(token: string): Promise<WorkspaceItem> {
  const workspaces = await listWorkspaces(token);
  const workspace = workspaces[0];
  if (!workspace) {
    throw new Error("No workspaces found in NocoDB");
  }

  console.log(`[noco:bootstrap] using default workspace \"${workspace.title}\" (${workspace.id})`);
  return workspace;
}

async function listBases(token: string, workspaceId: string): Promise<BaseItem[]> {
  const data = await fetchJson<{ list?: BaseItem[] }>(
    `${NOCO_URL}/api/v3/meta/workspaces/${workspaceId}/bases`,
    { headers: headers(token) },
  );
  return data.list ?? [];
}

async function createBase(token: string, workspaceId: string, title: string): Promise<BaseItem> {
  const base = await fetchJson<BaseItem>(`${NOCO_URL}/api/v3/meta/workspaces/${workspaceId}/bases`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify({ title }),
  });

  return {
    ...base,
    title: base.title || title,
  };
}

async function ensureBase(token: string, workspace: WorkspaceItem, baseName: string): Promise<BaseItem> {
  const bases = await listBases(token, workspace.id);
  const existing = findByTitle(bases, baseName);

  if (existing) {
    console.log(`[noco:bootstrap] base \"${existing.title}\" already exists (${existing.id})`);
    return existing;
  }

  const created = await createBase(token, workspace.id, baseName);
  console.log(`[noco:bootstrap] base \"${created.title}\" created (${created.id}) ✓`);
  return created;
}

async function listBaseSources(token: string, baseId: string): Promise<SourceItem[]> {
  const data = await fetchJson<{ list?: SourceItem[] }>(`${NOCO_URL}/api/v2/meta/bases/${baseId}/sources`, {
    headers: headers(token),
  });
  return data.list ?? [];
}

async function getIntegration(token: string, integrationId: string): Promise<IntegrationItem> {
  return fetchJson<IntegrationItem>(
    `${NOCO_URL}/api/v2/meta/integrations/${integrationId}?includeConfig=true`,
    { headers: headers(token) },
  );
}

async function findSourceByAliasOrDatabase(
  token: string,
  baseId: string,
  databaseName: string,
): Promise<SourceItem | null> {
  const sources = await listBaseSources(token, baseId);
  const normalizedDbName = databaseName.trim().toLowerCase();

  for (const source of sources) {
    if (source.type !== "pg" || source.deleted || source.is_local) {
      continue;
    }

    const alias = source.alias?.trim().toLowerCase();
    if (alias === normalizedDbName) {
      return source;
    }

    if (!source.fk_integration_id) {
      continue;
    }

    const integration = await getIntegration(token, source.fk_integration_id);
    const integrationDb = integration.config?.connection?.database?.trim().toLowerCase();
    if (integrationDb === normalizedDbName) {
      return source;
    }
  }

  return null;
}

function buildCreatePgSourceBody(databaseName: string): SourceCreateBody {
  return {
    alias: databaseName,
    type: "pg",
    config: {
      client: "pg",
      searchPath: ["public"],
      connection: {
        host: resolveNocoDbHost(config.db.host),
        port: config.db.port,
        user: config.db.user,
        password: config.db.password(),
        database: databaseName,
      },
    },
    enabled: true,
  };
}

async function createBaseSource(
  token: string,
  baseId: string,
  payload: SourceCreateBody,
): Promise<{ id: string }> {
  return fetchJson<{ id: string }>(`${NOCO_URL}/api/v2/meta/bases/${baseId}/sources`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify(payload),
  });
}

async function waitForSource(token: string, baseId: string, databaseName: string): Promise<SourceItem | null> {
  const deadline = Date.now() + SOURCE_POLL_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const source = await findSourceByAliasOrDatabase(token, baseId, databaseName);
    if (source && source.enabled && !source.deleted) {
      return source;
    }

    await sleep(POLL_MS);
  }

  return null;
}

async function ensureSourceForDatabase(token: string, baseId: string, databaseName: string): Promise<void> {
  const existing = await findSourceByAliasOrDatabase(token, baseId, databaseName);
  if (existing) {
    console.log(
      `[noco:bootstrap] source for database \"${databaseName}\" already exists (${existing.id})`,
    );
    return;
  }

  const payload = buildCreatePgSourceBody(databaseName);
  const createDeadline = Date.now() + SOURCE_POLL_TIMEOUT_MS;
  let job: { id: string } | null = null;

  while (!job) {
    try {
      job = await createBaseSource(token, baseId, payload);
      break;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const creationInProgress = message.includes("Another source creation is in progress for this base.");
      if (!creationInProgress || Date.now() >= createDeadline) {
        throw err;
      }

      console.log(`[noco:bootstrap] source creation still running for base ${baseId}; retrying...`);
      await sleep(POLL_MS);
    }
  }

  console.log(`[noco:bootstrap] source creation job started (${job.id}) for \"${databaseName}\"`);

  const created = await waitForSource(token, baseId, databaseName);
  if (!created) {
    throw new Error(`Timed out waiting for source creation for database ${databaseName}`);
  }

  console.log(`[noco:bootstrap] source ready for \"${databaseName}\" (${created.id}) ✓`);
}

// ── Attachment field setup ────────────────────────────────────────────────────

interface TableItem  { id: string; title: string }
interface FieldItem  { id: string; title: string; type: string }
interface TableSchema { id: string; title: string; fields?: FieldItem[] }

/** GET /api/v3/meta/bases/{baseId}/tables */
async function listTablesV3(token: string, baseId: string): Promise<TableItem[]> {
  const data = await fetchJson<{ list?: TableItem[] }>(
    `${NOCO_URL}/api/v3/meta/bases/${baseId}/tables`,
    { headers: headers(token) },
  );
  return data.list ?? [];
}

/** GET /api/v3/meta/bases/{baseId}/tables/{tableId} — returns schema incl. columns */
async function getTableSchema(token: string, baseId: string, tableId: string): Promise<TableSchema> {
  return fetchJson<TableSchema>(
    `${NOCO_URL}/api/v3/meta/bases/${baseId}/tables/${tableId}`,
    { headers: headers(token) },
  );
}

/**
 * Ensure a column has NocoDB UI type "Attachment".
 * Best-effort: logs and returns if the table/field is not found yet (run noco:sync first).
 * PATCH /api/v3/meta/bases/{baseId}/tables/{tableId}/fields/{columnId}
 */
async function ensureAttachmentField(
  token: string,
  baseId: string,
  tableName: string,
  fieldName: string,
): Promise<void> {
  try {
    const tables = await listTablesV3(token, baseId);
    const table = tables.find((t) => t.title.trim().toLowerCase() === tableName.toLowerCase());
    if (!table) {
      console.log(`[noco:bootstrap] table "${tableName}" not found — run noco:sync first`);
      return;
    }

    const schema = await getTableSchema(token, baseId, table.id);
    const field = (schema.fields ?? []).find(
      (c) => c.title.trim().toLowerCase() === fieldName.toLowerCase(),
    );
    if (!field) {
      console.log(`[noco:bootstrap] field "${fieldName}" not found in "${tableName}" — run noco:sync first`);
      return;
    }

    if (field.type === "Attachment") {
      console.log(`[noco:bootstrap] "${tableName}.${fieldName}" already Attachment type ✓`);
      return;
    }

    await fetchJson<unknown>(
      `${NOCO_URL}/api/v3/meta/bases/${baseId}/tables/${table.id}/fields/${field.id}`,
      {
        method:  "PATCH",
        headers: headers(token),
        body:    JSON.stringify({ title: field.title, type: "Attachment" }),
      },
    );
    console.log(`[noco:bootstrap] "${tableName}.${fieldName}" set to Attachment type ✓`);
  } catch (err: unknown) {
    // Non-fatal — cosmetic NocoDB UI type; data is still stored correctly
    console.warn(
      `[noco:bootstrap] could not set Attachment type for ${tableName}.${fieldName}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  try {
    await waitForNoco();

    await ensureDatabaseExists(PRIMARY_DB_NAME);
    await ensureDatabaseExists(TEST_DB_NAME);

    const token = await signIn();
    const workspace = await getDefaultWorkspace(token);
    const mainBase = await ensureBase(token, workspace, MAIN_BASE_NAME);
    const testBase = await ensureBase(token, workspace, TEST_BASE_NAME);

    await ensureSourceForDatabase(token, mainBase.id, PRIMARY_DB_NAME);
    await ensureSourceForDatabase(token, testBase.id, TEST_DB_NAME);

    // Set profile_photo to Attachment UI type in both bases
    // Requires noco:sync to have run first (columns must already exist in NocoDB metadata)
    await ensureAttachmentField(token, mainBase.id, "clients", "profile_photo");
    await ensureAttachmentField(token, testBase.id, "clients", "profile_photo");

    console.log("[noco:bootstrap] done ✓");
  } catch (err: unknown) {
    console.error("[noco:bootstrap] failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

main();
