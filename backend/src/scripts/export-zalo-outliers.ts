/**
 * export-zalo-outliers.ts
 *
 * 1. Bulk-sets zalo_medicine_name = med_name    where med_name    is 3–30 chars and override is NULL.
 * 2. Bulk-sets zalo_how_description = how_to_use where how_to_use is 3–80 chars and override is NULL.
 * 3. Exports medicines where either field is still outside range to a single CSV for manual editing.
 *    Fill in new_zalo_name (≤30) and/or new_zalo_desc (≤80), then run: import-zalo-overrides.ts
 *
 * Run:
 *   npx tsx --env-file=../.env.dev src/scripts/export-zalo-outliers.ts
 *
 * Output:
 *   backend/exports/zalo-outliers.csv
 */

import { writeFileSync } from "node:fs";
import { resolve }       from "node:path";
import { query }         from "../db/client";
import { getPool }       from "../db/client";

async function run(): Promise<void> {
  // ── 1. Bulk-fill valid names ───────────────────────────────────────────────
  const nameUpdate = await query(`
    UPDATE vietmis_medicines
    SET zalo_medicine_name = med_name
    WHERE char_length(med_name) BETWEEN 3 AND 30
      AND zalo_medicine_name IS NULL
  `);
  console.log(`✓ Bulk-updated ${nameUpdate.rowCount ?? 0} rows: zalo_medicine_name = med_name`);

  // ── 2. Bulk-fill valid how_to_use ─────────────────────────────────────────
  const descUpdate = await query(`
    UPDATE vietmis_medicines
    SET zalo_how_description = how_to_use
    WHERE how_to_use IS NOT NULL
      AND char_length(how_to_use) BETWEEN 3 AND 80
      AND zalo_how_description IS NULL
  `);
  console.log(`✓ Bulk-updated ${descUpdate.rowCount ?? 0} rows: zalo_how_description = how_to_use`);

  // ── 3. Export outliers: med_name outside 3–30 OR how_to_use outside 3–80 ──
  const result = await query<{
    medicine_id:          number;
    med_name_len:         string;
    med_name:             string;
    zalo_medicine_name:   string | null;
    how_to_use_len:       string | null;
    how_to_use:           string | null;
    zalo_how_description: string | null;
  }>(`
    SELECT
      medicine_id,
      char_length(med_name)   AS med_name_len,
      med_name,
      zalo_medicine_name,
      CASE WHEN how_to_use IS NOT NULL THEN char_length(how_to_use) END AS how_to_use_len,
      how_to_use,
      zalo_how_description
    FROM vietmis_medicines
    WHERE (char_length(med_name) > 30 OR char_length(med_name) < 3)
       OR (how_to_use IS NOT NULL AND (char_length(how_to_use) > 80 OR char_length(how_to_use) < 3))
    ORDER BY med_name_len DESC, medicine_id
  `);

  const count = result.rowCount ?? 0;
  console.log(`✓ Found ${count} outlier medicines`);

  if (count === 0) {
    console.log("  → All medicines within valid ranges. Nothing to export.");
    await getPool().end();
    return;
  }

  function escapeCsv(value: string | null | number | undefined): string {
    if (value === null || value === undefined) return "";
    const s = String(value);
    if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  }

  const header = [
    "medicine_id",
    "med_name_len",
    "med_name",
    "zalo_medicine_name",
    "new_zalo_name",       // ← fill in if med_name_len > 30 or < 3  (max 36 chars)
    "how_to_use_len",
    "how_to_use",
    "zalo_how_description",
    "new_zalo_desc",       // ← fill in if how_to_use_len > 80 or < 3 (max 90 chars)
  ].join(",");

  const rows = result.rows.map((r) =>
    [
      r.medicine_id,
      r.med_name_len,
      escapeCsv(r.med_name),
      escapeCsv(r.zalo_medicine_name),
      "",
      escapeCsv(r.how_to_use_len),
      escapeCsv(r.how_to_use),
      escapeCsv(r.zalo_how_description),
      "",
    ].join(",")
  );

  const csv     = [header, ...rows].join("\n");
  const outPath = resolve(__dirname, "../../exports/zalo-outliers.csv");
  writeFileSync(outPath, csv, "utf-8");

  console.log(`✓ Exported to ${outPath}`);
  console.log("  → Fill new_zalo_name (≤30) and/or new_zalo_desc (≤80), then run: import-zalo-overrides.ts");

  await getPool().end();
}

run().catch((err: unknown) => {
  console.error("Script failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
