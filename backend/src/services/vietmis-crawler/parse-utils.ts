/**
 * parse-utils.ts — Shared parsing utilities for vietmis.vn crawler data.
 *
 * No external dependencies — plain regex + parseInt.
 * All functions are pure and safe to call with any string input.
 */

// ── Date parsing ──────────────────────────────────────────────────────────────

/**
 * Parse Vietnamese date string "DD/MM/YYYY HH:mm" → Date (UTC, adjusted from VN timezone UTC+7).
 * Also handles "DD/MM/YYYY" without time component (assumes 00:00 VN time).
 * Returns null if the string is empty or unparseable.
 */
export function parseViDate(raw: string): Date | null {
  if (!raw) return null;
  const trimmed = raw.trim();

  // Match "DD/MM/YYYY HH:mm" or "DD/MM/YYYY"
  const m = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (!m) return null;

  const day    = Number.parseInt(m[1], 10);
  const month  = Number.parseInt(m[2], 10) - 1; // JS months are 0-based
  const year   = Number.parseInt(m[3], 10);
  const hour   = m[4] !== undefined ? Number.parseInt(m[4], 10) : 0;
  const minute = m[5] !== undefined ? Number.parseInt(m[5], 10) : 0;

  // Validate ranges
  if (month < 0 || month > 11) return null;
  if (day < 1 || day > 31)     return null;
  if (year < 1900 || year > 2100) return null;

  // Construct as UTC, subtracting 7 hours for VN timezone (UTC+7)
  const d = new Date(Date.UTC(year, month, day, hour - 7, minute, 0, 0));
  if (Number.isNaN(d.getTime())) return null;

  return d;
}

/** @deprecated Use parseViDate() instead. Returns unix seconds for backward compatibility. */
export function parseViDateToUnix(raw: string): number | null {
  const d = parseViDate(raw);
  return d ? Math.floor(d.getTime() / 1000) : null;
}

// ── Phone number normalization ─────────────────────────────────────────────────

/**
 * Normalize a raw Vietnamese phone number to E.164 format with +84 prefix.
 *
 * Rules:
 *  - Strip all spaces, dashes, dots, parentheses
 *  - If starts with "0": replace leading 0 with +84
 *  - If starts with "84": prepend +
 *  - If starts with "+84": keep as-is
 *  - Result must be 12 chars exactly (+84 + 9 digits)
 *  - Returns null if the cleaned number doesn't match Vietnam's format
 *
 * Original phone is always preserved in phone_raw — this is additive only.
 */
export function normalizePhone(raw: string): string | null {
  if (!raw) return null;

  // Extract only digits and leading +
  const cleaned = raw.replace(/[^\d+]/g, "");
  if (!cleaned) return null;

  let normalized = cleaned;

  if (normalized.startsWith("+84")) {
    // already E.164 — validate length
  } else if (normalized.startsWith("84") && normalized.length === 11) {
    normalized = "+" + normalized;
  } else if (normalized.startsWith("0") && normalized.length === 10) {
    normalized = "+84" + normalized.slice(1);
  } else {
    return null; // unrecognized format
  }

  // Recover from a common data-entry typo where both the country code AND the
  // trunk-prefix 0 were typed (e.g. "+84 0900000000"). The branches above leave
  // this as "+840xxxxxxxxx" (13 chars). Strip the redundant 0.
  // Real VN numbers in E.164 never have 0 right after +84 (mobiles use [3-9],
  // landline area codes drop their leading 0 when going international).
  if (normalized.startsWith("+840") && normalized.length === 13) {
    normalized = "+84" + normalized.slice(4);
  }

  // Final validation: +84 followed by exactly 9 digits
  if (!/^\+84[3-9]\d{8}$/.test(normalized)) return null;

  return normalized;
}

// ── Gender / age parsing ──────────────────────────────────────────────────────

/**
 * Parse the parenthesized gender-age string from prescription list HTML.
 * Input examples: "(Nam - 103)", "(Nữ - 45)", "(Nam)", ""
 *
 * Returns { genderRaw, age }:
 *   genderRaw: "Nam" | "Nữ" | "" (raw site value)
 *   age:       number | null (patient age as uint)
 */
export function parseGenderAge(raw: string): { genderRaw: string; age: number | null } {
  if (!raw) return { genderRaw: "", age: null };

  // Strip outer parens if present
  const inner = raw.replace(/^\s*\(|\)\s*$/g, "").trim();

  const parts = inner.split(/\s*[-–]\s*/);
  const genderRaw = parts[0]?.trim() ?? "";
  const agePart   = parts[1]?.trim() ?? "";
  const age        = agePart ? parseUint(agePart) : null;

  return { genderRaw, age };
}

/**
 * Map raw Vietnamese gender string to DB enum value.
 */
export function parseGender(raw: string): "male" | "female" | "other" {
  const v = raw.trim().toLowerCase();
  if (v === "nam") return "male";
  if (v === "nữ" || v === "nu") return "female";
  return "other";  // "khác" and any unrecognised value
}

// ── Number parsing ─────────────────────────────────────────────────────────────

/**
 * Parse a string as a non-negative integer (uint).
 * Returns null if the value is empty, non-numeric, negative, or fractional.
 */
export function parseUint(raw: string): number | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/[,.\s]/g, ""); // strip separators
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// ── String sanitization ───────────────────────────────────────────────────────

/**
 * Sanitize a name or short text field for safe storage.
 *
 * - Strips null bytes (Postgres rejects \x00)
 * - Strips non-printable control chars (keeps spaces)
 * - Truncates to maxLen (default 200)
 * - Does NOT strip Vietnamese characters, punctuation, or ()!@ staff notation
 * - Does NOT strip potential injection chars — parameterized queries handle that
 */
export function sanitizeName(raw: string, maxLen = 200): string {
  if (!raw) return "";
  let s = raw
    .replace(/\x00/g, "")          // null bytes — Postgres rejects these
    .replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ") // control chars except \n \t
    .replace(/  +/g, " ")
    .trim();
  if (s.length > maxLen) s = s.slice(0, maxLen);
  return s;
}

// ── Code format validation ────────────────────────────────────────────────────

/**
 * Returns true if the value looks like a valid prescription code.
 * Format: DT + YYMMDD (6 digits) + sequential (3+ digits) = DT\d{9,} minimum.
 * The sequential part may grow beyond 3 digits as volume increases, so the
 * total digit count is unbounded — use \d{9,} not \d{9}.
 */
export function isValidPrescriptionCode(raw: string): boolean {
  return /^DT\d{9,}$/.test(raw.trim());
}

/**
 * Returns true if the value looks like a valid patient code.
 * Format: BN + YYMMDD (6 digits) + sequential (3+ digits) = BN\d{9,} minimum.
 * Same unbounded growth rule as DT codes.
 */
export function isValidPatientCode(raw: string): boolean {
  return /^BN\d{9,}$/.test(raw.trim());
}

/**
 * Sanitize a longer text field (notes, diagnosis, address).
 * Like sanitizeName but preserves newlines and allows a larger maxLen.
 */
export function sanitizeText(raw: string, maxLen = 2000): string {
  if (!raw) return "";
  let s = raw
    .replace(/\x00/g, "")
    .replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
    .replace(/  +/g, " ")
    .trim();
  if (s.length > maxLen) s = s.slice(0, maxLen);
  return s;
}
