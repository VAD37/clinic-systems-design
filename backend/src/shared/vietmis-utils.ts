/**
 * vietmis-utils.ts — Pure transform helpers for vietmis raw data.
 * No DB, no I/O. Shared by db-sync and any caller that normalises vietmis values.
 */

/** Extract 4-digit birth year from age strings like "1996 (30T)" or "1949 (77T)". */
export function parseBirthYear(raw: string | null): number | null {
  if (!raw) return null;
  const m = raw.match(/\b(\d{4})\b/);
  return m ? parseInt(m[1], 10) : null;
}

/** Map Vietnamese gender strings to app enum. */
export function mapGender(raw: string | null): "male" | "female" | "other" {
  if (!raw) return "other";
  const lower = raw.toLowerCase();
  if (lower === "nam") return "male";
  if (lower === "nữ" || lower === "nu") return "female";
  return "other";  // "khác" and any unrecognised value
}
