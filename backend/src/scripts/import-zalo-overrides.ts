/**
 * import-zalo-overrides.ts
 *
 * Reads backend/exports/zalo-outliers.csv (edited by hand) and applies:
 *   - new_zalo_name  → zalo_medicine_name   (validates 3–36 chars)
 *   - new_zalo_desc  → zalo_how_description (validates 3–90 chars)
 *
 * Rows with empty new_zalo_name or new_zalo_desc are silently skipped.
 *
 * Run:
 *   npx tsx --env-file=../.env.dev src/scripts/import-zalo-overrides.ts
 */

import { readFileSync } from "node:fs";
import { resolve }      from "node:path";
import { query }        from "../db/client";
import { getPool }      from "../db/client";

interface CsvRow {
  medicine_id:   number;
  new_zalo_name: string;
  new_zalo_desc: string;
}

function splitCsvLine(line: string): string[] {
  const result: string[] = [];
  let current  = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i++; }
      else { inQuotes = !inQuotes; }
    } else if (ch === "," && !inQuotes) {
      result.push(current); current = "";
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

function parseCsv(content: string): CsvRow[] {
  const lines  = content.replace(/\r\n/g, "\n").split("\n").filter(Boolean);
  const header = lines[0].split(",");

  const idxId   = header.indexOf("medicine_id");
  const idxName = header.indexOf("new_zalo_name");
  const idxDesc = header.indexOf("new_zalo_desc");

  if (idxId === -1 || idxName === -1 || idxDesc === -1) {
    throw new Error("CSV missing required columns: medicine_id, new_zalo_name, new_zalo_desc");
  }

  const rows: CsvRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i]);
    const rawId   = cols[idxId]?.trim()   ?? "";
    const rawName = cols[idxName]?.trim() ?? "";
    const rawDesc = cols[idxDesc]?.trim() ?? "";

    if (!rawId) continue;
    const medicine_id = parseInt(rawId, 10);
    if (isNaN(medicine_id)) continue;
    if (!rawName && !rawDesc) continue;  // nothing to do for this row

    rows.push({ medicine_id, new_zalo_name: rawName, new_zalo_desc: rawDesc });
  }
  return rows;
}

async function run(): Promise<void> {
  const csvPath = resolve(__dirname, "../../exports/zalo-outliers.csv");
  const content = readFileSync(csvPath, "utf-8");
  const rows    = parseCsv(content);

  console.log(`Loaded ${rows.length} actionable rows from CSV`);

  let nameUpdated = 0;
  let descUpdated = 0;
  let skipped     = 0;

  for (const row of rows) {
    // ── zalo_medicine_name ────────────────────────────────────────────────────
    if (row.new_zalo_name) {
      const len = row.new_zalo_name.length;
      if (len < 3 || len > 36) {
        console.warn(`  SKIP name  medicine_id=${row.medicine_id}: "${row.new_zalo_name}" is ${len} chars (need 3–36)`);
        skipped++;
      } else {
        await query(
          `UPDATE vietmis_medicines SET zalo_medicine_name = $1 WHERE medicine_id = $2`,
          [row.new_zalo_name, row.medicine_id]
        );
        nameUpdated++;
      }
    }

    // ── zalo_how_description ──────────────────────────────────────────────────
    if (row.new_zalo_desc) {
      const len = row.new_zalo_desc.length;
      if (len < 3 || len > 90) {
        console.warn(`  SKIP desc  medicine_id=${row.medicine_id}: "${row.new_zalo_desc}" is ${len} chars (need 3–90)`);
        skipped++;
      } else {
        await query(
          `UPDATE vietmis_medicines SET zalo_how_description = $1 WHERE medicine_id = $2`,
          [row.new_zalo_desc, row.medicine_id]
        );
        descUpdated++;
      }
    }
  }

  console.log(`✓ zalo_medicine_name  updated: ${nameUpdated}`);
  console.log(`✓ zalo_how_description updated: ${descUpdated}`);
  if (skipped > 0) console.warn(`  Skipped ${skipped} fields (invalid length — fix and re-run)`);

  await getPool().end();
}

run().catch((err: unknown) => {
  console.error("Script failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
