/**
 * @ai-generated
 * Author intent: single shared pg.Pool for all backend services — never create separate pools.
 * Plan: Sub-project A — DB Infrastructure + Playwright Scout (2026-03-21)
 */

import { Pool, QueryResult, QueryResultRow } from "pg";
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
    throw new Error(`DB query failed: ${msg}\nSQL: ${sql.slice(0, 200)}`);
  }
}

/** Close the pool (call on graceful shutdown). */
export async function closePool(): Promise<void> {
  if (_pool) {
    await _pool.end();
    _pool = null;
  }
}
