/**
 * Vitest globalSetup for integration + crawler projects.
 *
 * Ensures the clinic_test database exists and schema is applied.
 * Does NOT seed data — tests manage their own seed/cleanup via helpers.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client, Pool } from "pg";
import { config } from "../../src/shared/config";

async function ensureDatabase(): Promise<void> {
  const dbName = config.db.name;
  const client = new Client({
    host: config.db.host,
    port: config.db.port,
    database: "postgres",
    user: config.db.user,
    password: config.db.password(),
    connectionTimeoutMillis: 5_000,
  });

  await client.connect();
  try {
    const res = await client.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [dbName],
    );
    if (res.rowCount === 0) {
      await client.query(`CREATE DATABASE "${dbName}"`);
      console.log(`[setup-db] database "${dbName}" created`);
    }
  } finally {
    await client.end();
  }
}

async function applySchema(): Promise<void> {
  const schemaPath = join(__dirname, "../../src/db/schema.sql");
  const sql = readFileSync(schemaPath, "utf-8");

  const pool = new Pool({
    host: config.db.host,
    port: config.db.port,
    database: config.db.name,
    user: config.db.user,
    password: config.db.password(),
    max: 1,
    connectionTimeoutMillis: 5_000,
  });

  try {
    await pool.query(sql);
    // Schema seeds notifications_enabled=false (safe-by-default for prod). Tests
    // expect sends to happen by default — flip it on for the test DB.
    await pool.query(
      `UPDATE settings SET enabled = true WHERE key_name = 'notifications_enabled'`,
    );
    console.log(`[setup-db] schema applied to "${config.db.name}"`);
  } finally {
    await pool.end();
  }
}

export async function setup(): Promise<void> {
  await ensureDatabase();
  await applySchema();
}
