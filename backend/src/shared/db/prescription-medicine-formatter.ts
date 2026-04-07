/**
 * shared/db/prescription-medicine-formatter.ts
 *
 * Resolves Zalo-safe medicine names and composed value strings for a
 * prescription's medicine list before sending a Zalo message.
 *
 * KEY  = medicine name   — 3–36 chars
 * VALUE = composed string — 3–90 chars, includes quantity, unit, and usage
 *
 * Resolution order for the name:
 *   1. DB override  — vietmis_medicines.zalo_medicine_name
 *   2. Raw name from prescription
 *   3. Hard fallback: prefix "Thuốc" (too short) or truncate to 36 (too long)
 *
 * Resolution order for the composed value ({qty} {unit}. {usage}):
 *   1. Resolve best usage text: DB override → raw usage → FALLBACK_USAGE_TEXT
 *   2. Format: "{qty} {unit}. {usage}" — falls back to FALLBACK_USAGE_TEXT if too long
 *
 * Returned ZaloMedicineRow.quantity and .unit are set to null because they are
 * already embedded in .usage — this prevents message-formatters.ts from
 * double-composing them.
 */

import { query } from "../../db/client";

// ── Field limits — mirror DB CHECK constraints on vietmis_medicines ───────────

export const ZALO_MED_NAME_MIN = 3;
export const ZALO_MED_NAME_MAX = 36;
export const ZALO_MED_USAGE_MIN = 3;
export const ZALO_MED_USAGE_MAX = 90;

// ── Fallback strings — change here only, referenced nowhere else ──────────────

export const FALLBACK_NAME_PREFIX = "Thuốc";
export const FALLBACK_USAGE_TEXT  = "Theo lời dặn bác sỹ";

// ── Types ─────────────────────────────────────────────────────────────────────

/** One row from vietmis_prescription_medicines (include medicine_id for DB lookup). */
export interface RawPrescriptionMedicine {
  medicine_id: number | null;
  name:        string;
  quantity:    string | number | null;
  unit:        string | null;
  usage:       string | null;
}

/** Formatted medicine row ready for Zalo message rendering. */
export interface ZaloMedicineRow {
  name:     string;
  quantity: string | number | null;
  unit:     string | null;
  usage:    string | null;
}

// ── Pure format helpers (exported for unit testing) ───────────────────────────

/**
 * Returns a Zalo-safe medicine name.
 * @param raw      — name from vietmis_prescription_medicines
 * @param override — zalo_medicine_name from vietmis_medicines (null = not set)
 */
export function formatMedicineName(raw: string, override: string | null): string {
  // 1. DB override
  if (override !== null) {
    const len = override.length;
    if (len >= ZALO_MED_NAME_MIN && len <= ZALO_MED_NAME_MAX) return override;
  }

  // 2. Raw value within limits
  if (raw.length >= ZALO_MED_NAME_MIN && raw.length <= ZALO_MED_NAME_MAX) return raw;

  // 3. Hard fallback
  if (raw.length < ZALO_MED_NAME_MIN) {
    // prefix then truncate in case the combined string somehow exceeds max
    return `${FALLBACK_NAME_PREFIX} ${raw}`.slice(0, ZALO_MED_NAME_MAX);
  }

  // raw.length > ZALO_MED_NAME_MAX — hard truncate
  return raw.slice(0, ZALO_MED_NAME_MAX);
}

/**
 * Composes the Zalo VALUE string (≤90 chars) from quantity, unit, and usage.
 *
 * Format: "{qty} {unit}. {usageText}" or FALLBACK_USAGE_TEXT if it exceeds the limit.
 * When quantity is null, no prefix is added; only usage length is validated.
 */
export function composeZaloValue(
  quantity: string | number | null,
  unit:     string | null,
  rawUsage: string | null,
  override: string | null,
): string {
  // Resolve best usage text: DB override → raw usage → fallback
  let usageText: string;
  if (override !== null && override.length >= ZALO_MED_USAGE_MIN) {
    usageText = override;
  } else if (rawUsage !== null && rawUsage.length >= ZALO_MED_USAGE_MIN) {
    usageText = rawUsage;
  } else {
    usageText = FALLBACK_USAGE_TEXT;
  }

  if (quantity === null) {
    return usageText.length <= ZALO_MED_USAGE_MAX ? usageText : FALLBACK_USAGE_TEXT;
  }

  const u = (unit ?? "").trim();

  // "{qty} {unit}. {usage}" or "{qty}. {usage}" when no unit
  const composed = u ? `${quantity} ${u}. ${usageText}` : `${quantity}. ${usageText}`;
  if (composed.length <= ZALO_MED_USAGE_MAX) return composed;

  // Fallback when composed string exceeds limit
  return FALLBACK_USAGE_TEXT;
}

// ── DB batch resolver ─────────────────────────────────────────────────────────

interface ZaloOverride {
  zalo_medicine_name:    string | null;
  zalo_how_description:  string | null;
}

/**
 * Formats a prescription's medicine list for Zalo delivery.
 *
 * 1. Batch-queries vietmis_medicines for any nurse-set zalo overrides.
 * 2. Applies FALLBACK_NAME_PREFIX / FALLBACK_USAGE_TEXT where needed.
 *
 * Never throws — individual formatting failures fall back gracefully.
 */
export async function resolveZaloMedicineRows(
  rows: RawPrescriptionMedicine[],
): Promise<ZaloMedicineRow[]> {
  // Collect medicine_ids for batch lookup (skip nulls)
  const ids = rows
    .map((r) => r.medicine_id)
    .filter((id): id is number => id !== null);

  // Build override map: medicine_id → { zalo_medicine_name, zalo_how_description }
  const overrideMap = new Map<number, ZaloOverride>();

  if (ids.length > 0) {
    const res = await query<{ medicine_id: number } & ZaloOverride>(
      `SELECT medicine_id, zalo_medicine_name, zalo_how_description
         FROM vietmis_medicines
        WHERE medicine_id = ANY($1)`,
      [ids],
    );
    for (const row of res.rows) {
      overrideMap.set(row.medicine_id, {
        zalo_medicine_name:   row.zalo_medicine_name,
        zalo_how_description: row.zalo_how_description,
      });
    }
  }

  return rows.map((r) => {
    const override = r.medicine_id !== null ? (overrideMap.get(r.medicine_id) ?? null) : null;
    return {
      name:     formatMedicineName(r.name, override?.zalo_medicine_name ?? null),
      // quantity and unit are embedded inside `usage` by composeZaloValue.
      // Setting them to null prevents message-formatters.ts from double-composing.
      quantity: null,
      unit:     null,
      usage:    composeZaloValue(
        r.quantity,
        r.unit,
        r.usage,
        override?.zalo_how_description ?? null,
      ),
    };
  });
}
