/**
 * @ai-generated
 * Author intent: single shared pg.Pool for all backend services — never create separate pools.
 * Plan: Sub-project A — DB Infrastructure + Playwright Scout (2026-03-21)
 */

import { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { config } from "../shared/config.js";

let _pool: Pool | null = null;

/** Returns the shared connection pool, creating it on first call. */
export function getPool(): Pool {
  if (!_pool) {
    _pool = new Pool({
      host:     config.db.host,
      port:     config.db.port,
      database: config.db.name,
      user:     config.db.user,
      password: config.db.password(),
      // keep connections alive between jobs; small max for local/clinic-0 use
      max:              5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });

    _pool.on("error", (err) => {
      // log but don't crash — individual queries will surface errors as needed
      console.error("[db] unexpected pool error:", err.message);
    });
  }
  return _pool;
}

/**
 * Run a parameterized query. Always use $1/$2/... placeholders — never string-interpolate SQL.
 * Wraps pg errors with the query text for easier debugging.
 */
export async function query<T extends QueryResultRow = QueryResultRow>(
  sql: string,
  params: unknown[] = []
): Promise<QueryResult<T>> {
  try {
    return await getPool().query<T>(sql, params);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const wrapped = new Error(`DB query failed: ${msg}\nSQL: ${sql.slice(0, 200)}`);
    // Preserve the Postgres SQLSTATE (e.g. '42P10') so callers can branch on the error
    // code — the raw pg error is otherwise dropped by this re-wrap. Additive: callers
    // that don't read `.code` are unaffected.
    if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") {
      Object.defineProperty(wrapped, "code", { value: err.code, enumerable: true });
    }
    throw wrapped;
  }
}

/**
 * Anything that can run a parameterized query — the shared Pool (via the exported
 * `query`), or a PoolClient bound to an open transaction. Lets `enqueueOutbox` run
 * inside a caller's transaction (Invariant 7) without knowing which it received.
 */
export interface Queryable { query: PoolClient["query"]; }

/**
 * Run fn inside a single transaction on one pooled client. Commits on resolve,
 * rolls back on throw, always releases the client. This is the primitive that makes
 * "enqueue the outbox row in the same transaction as the state change" possible.
 */
export async function withTransaction<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { /* connection already broken */ }
    throw err;
  } finally {
    client.release();
  }
}

/** Close the pool (call on graceful shutdown). */
export async function closePool(): Promise<void> {
  if (_pool) {
    await _pool.end();
    _pool = null;
  }
}
