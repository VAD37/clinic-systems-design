/**
 * patient-detail.ts — Scrape patient profile pages via GET /patient/{BN...}.
 *
 * Each page contains:
 *   HEADER: Mã số, Họ tên, Tuổi/Năm sinh, Giới tính, Điện thoại, Địa chỉ, Nghề nghiệp
 *   NOTES:  Ghi chú — free-form textarea (multi-line)
 *   IMAGE:  Patient photo (/_HS_/... path) — downloaded to exports/images/{BN...}.jpg
 *   TABLE:  Lịch sử khám bệnh — Ngày | Mã đơn thuốc | Chẩn đoán | Lời dặn | Ngày tái khám
 *   FILES:  File liên quan — Ngày | Tiêu đề file | Nhóm | Ghi chú | Xem
 *
 * BN code source (in order of priority):
 *   1. --codes=BN990000005,BN251028002   single-patient testing / override
 *   2. Patient list page (/_a1_1-117_14-patient_2-1.html) — 200/page, all pages
 *
 * Output (testing/validation mode):
 *   backend/exports/patient-details.xlsx   (streaming write — low memory)
 *   backend/exports/images/{BN...}.jpg
 *
 * DB mode (future): scrapePatientProfile() → sanitizeProfile() → toDbInsert() → upsert()
 *   Excel/JSON export is bypassed in DB mode.
 *
 * CLI:
 *   npm run crawler -- --action=scrape-patient-details --codes=BN990000005
 *   npm run crawler -- --action=scrape-patient-details
 *   npm run crawler -- --action=debug-patient-details --codes=BN990000005
 */

import fs from "fs/promises";
import path from "path";
import { load } from "cheerio";
import type { BrowserContext, Page } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import {
  setMaxPageSize,
  getPageCount,
  goToPage,
  extractTableRows,
  extractTableHeaders,
  clearDateRange,
  sortByCreatedDateDesc,
} from "./page-helpers";
import { isValidPatientCode } from "./parse-utils";

const SVC = "patient-detail";
const LIST_PATH = "/_a1_1-117_14-patient_2-1.html";
const EXPORTS_DIR = path.resolve("exports");

// ── Types ──────────────────────────────────────────────────────────────────────

export interface FileAttachment {
  date:         string;
  title:        string;
  group:        string;
  note:         string;
  downloadPath: string;  // relative URL: /Pages/Download.aspx?f=<token>&open=1
  fileType:     string;  // from data-e attribute: "pdf", "doc", etc.
}

export interface DataQualityIssue {
  field:     string;
  issue:     string;    // e.g. "truncated:200", "stripped_null_bytes", "injection_chars_detected"
  original?: string;    // first 80 chars of the original value before sanitization
}

export interface PatientProfile {
  patientId:     string;
  name:          string;
  ageBirth:      string;
  gender:        string;
  phone:         string;
  address:       string;
  job:           string;
  notes:         string;           // "Ghi chú" free-form textarea (multi-line)
  imageUrl:      string;
  attachedFiles: FileAttachment[]; // "File liên quan" table rows
  exams: Array<{
    date:           string;
    prescriptionId: string;
    diagnosis:      string;
    note:           string;
    revisitDate:    string;
  }>;
  qualityIssues: DataQualityIssue[]; // populated by sanitizeProfile() — empty means clean
}

function isLikelyLoginHtml(html: string): boolean {
  const lowered = html.toLowerCase();
  return (
    lowered.includes("a_login_username") ||
    lowered.includes("a_login_password") ||
    lowered.includes("quên mật khẩu") ||
    lowered.includes("forgot password") ||
    lowered.includes("tên đăng nhập")
  );
}

function absolutizeUrl(url: string): string {
  if (!url) return "";
  if (/^https?:\/\//i.test(url)) return url;
  return new URL(url, config.vietmis.baseUrl).toString();
}

export async function fetchPatientProfileHtml(page: Page, patientId: string): Promise<string> {
  const url = `${config.vietmis.baseUrl}/patient/${patientId}`;
  const response = await page.request.get(url, { timeout: 30000 });
  if (response.status() >= 400) {
    throw new Error(`GET ${url} failed with status ${response.status()}`);
  }

  const html = await response.text();
  if (isLikelyLoginHtml(html)) {
    throw new Error(`GET ${url} returned login page instead of patient detail`);
  }

  return html;
}

export function parsePatientProfileHtml(html: string, patientId: string): PatientProfile {
  const $ = load(html);
  const result: PatientProfile = {
    patientId,
    name: "",
    ageBirth: "",
    gender: "",
    phone: "",
    address: "",
    job: "",
    notes: "",
    imageUrl: "",
    attachedFiles: [],
    exams: [],
    qualityIssues: [],
  };

  const imageSrc = $("img[src*='/_HS_/']").first().attr("src") ?? "";
  result.imageUrl = absolutizeUrl(imageSrc);

  const labelMap: Record<string, keyof Pick<PatientProfile, "patientId" | "name" | "ageBirth" | "gender" | "phone" | "address" | "job">> = {
    "mã số": "patientId",
    "họ tên": "name",
    "tuổi": "ageBirth",
    "năm sinh": "ageBirth",
    "giới tính": "gender",
    "điện thoại": "phone",
    "địa chỉ": "address",
    "nghề nghiệp": "job",
  };

  for (const row of $("tr").toArray()) {
    const cells = $(row).find("td");
    if (cells.length < 2) continue;

    const labelText = cells.eq(0).text().replace(/:/g, "").trim().toLowerCase();
    const rawSecond = cells.eq(1).text().trim();
    const valueText = cells.length >= 3 && (rawSecond === ":" || rawSecond === "")
      ? cells.eq(2).text().trim()
      : rawSecond;

    for (const [label, field] of Object.entries(labelMap)) {
      if (labelText.includes(label) && !String(result[field] ?? "")) {
        result[field] = valueText as never;
        break;
      }
    }
  }

  if (!result.phone) {
    const bodyText = $("body").text();
    const phoneMatch = bodyText.match(/\b(0[3-9][0-9]{8})\b/);
    if (phoneMatch) {
      result.phone = phoneMatch[1] ?? "";
    }
  }

  let examTable: ReturnType<typeof $> | null = null;
  for (const table of $("table").toArray()) {
    const headerText = $(table).find("tr").first().text().toLowerCase();
    if (headerText.includes("đơn thuốc") || headerText.includes("mã đơn thuốc")) {
      examTable = $(table);
      break;
    }
  }

  if (examTable) {
    const headerCells = examTable.find("tr").first().find("th, td");
    let colDate = 0;
    let colPresc = 1;
    let colDiag = 2;
    let colNote = 3;
    let colRevisit = 4;

    headerCells.each((index, element) => {
      const text = $(element).text().toLowerCase().trim();
      if (text.includes("ngày") && colDate === 0 && index > 0) colDate = index;
      else if (text.includes("đơn thuốc") || text.includes("mã đơn")) colPresc = index;
      else if (text.includes("chẩn đoán")) colDiag = index;
      else if (text.includes("lời dặn") || text.includes("ghi chú")) colNote = index;
      else if (text.includes("tái khám")) colRevisit = index;
    });

    const rows = examTable.find("tbody tr").length > 0
      ? examTable.find("tbody tr").toArray()
      : examTable.find("tr").slice(1).toArray();

    for (const row of rows) {
      const cells = $(row).find("td");
      if (cells.length < 2) continue;

      const get = (idx: number): string => cells.eq(idx).text().trim();
      const prescriptionId = get(colPresc);
      if (!/^DT/.test(prescriptionId)) continue;

      result.exams.push({
        date: get(colDate),
        prescriptionId,
        diagnosis: get(colDiag),
        note: get(colNote),
        revisitDate: get(colRevisit),
      });
    }
  }

  let fileTable: ReturnType<typeof $> | null = null;
  for (const table of $("table").toArray()) {
    const headerText = $(table).find("tr").first().text().toLowerCase();
    if (headerText.includes("tiêu đề file")) {
      fileTable = $(table);
      break;
    }
  }

  if (fileTable) {
    const rows = fileTable.find("tbody tr").length > 0
      ? fileTable.find("tbody tr").toArray()
      : fileTable.find("tr").slice(1).toArray();

    for (const row of rows) {
      const cells = $(row).find("td");
      if (cells.length < 2) continue;
      const get = (idx: number): string => cells.eq(idx).text().trim();
      const viewDiv = cells.eq(4).find("[data-v]").first();

      result.attachedFiles.push({
        date: get(0),
        title: get(1),
        group: get(2),
        note: get(3),
        downloadPath: viewDiv.attr("data-v") ?? "",
        fileType: viewDiv.attr("data-e") ?? "",
      });
    }
  }

  let notesText = "";
  for (const noteDiv of $("div[style*='border-radius']").toArray()) {
    const text = $(noteDiv).text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    if (text.length > 0) {
      notesText = text;
      break;
    }
  }
  result.notes = notesText;

  return result;
}

// ── Text sanitization ──────────────────────────────────────────────────────────

/**
 * Sanitize a single text field for safe storage.
 *
 * Rules:
 *  - Strip null bytes (\x00) — PostgreSQL rejects these outright
 *  - Strip non-printable control chars (keep \n \t if keepNewlines=true)
 *  - Truncate to maxLen characters
 *  - FLAG (but do NOT strip) injection-looking patterns — Postgres parameterized queries handle them
 *
 * Punctuation like ()!@ in names is valid clinic staff notation — never stripped.
 */
function sanitizeText(
  value: string,
  opts: { maxLen: number; field: string; keepNewlines?: boolean },
): { clean: string; issues: DataQualityIssue[] } {
  const issues: DataQualityIssue[] = [];
  let s = value;

  // 1. Strip null bytes — PostgreSQL TEXT columns reject \x00
  if (s.includes("\x00")) {
    s = s.replace(/\x00/g, "");
    issues.push({ field: opts.field, issue: "stripped_null_bytes", original: value.slice(0, 80) });
  }

  // 2. Strip non-printable control characters
  //    keepNewlines=true preserves \n (0x0A) and \t (0x09) for textarea fields
  const controlRegex = opts.keepNewlines
    ? /[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g   // keep \n(0A) \t(09)
    : /[\x00-\x1f\x7f]/g;                      // strip all control chars including \n
  if (controlRegex.test(s)) {
    s = s.replace(controlRegex, " ").replace(/  +/g, " ").trim();
    issues.push({ field: opts.field, issue: "stripped_control_chars", original: value.slice(0, 80) });
  }

  // 3. Truncate — log original prefix so faulty records are traceable
  if (s.length > opts.maxLen) {
    issues.push({ field: opts.field, issue: `truncated:${opts.maxLen}`, original: s.slice(0, 80) });
    s = s.slice(0, opts.maxLen);
  }

  // 4. Flag injection-like patterns (do not strip — parameterized queries protect the DB)
  const injectionPatterns: RegExp[] = [
    /['";]\s*(DROP|INSERT|UPDATE|DELETE|SELECT|CREATE|ALTER)\s/i,
    /<!--/,
    /<script/i,
    /<img\s/i,
    /javascript:/i,
  ];
  for (const pat of injectionPatterns) {
    if (pat.test(value)) {
      issues.push({ field: opts.field, issue: "injection_chars_detected", original: value.slice(0, 80) });
      break;
    }
  }

  return { clean: s, issues };
}

/**
 * Sanitize all text fields of a scraped PatientProfile in-place.
 * Populates profile.qualityIssues with any issues found.
 *
 * Call this immediately after scrapePatientProfile() and before any export or DB write.
 * Records with non-empty qualityIssues should be reviewed — they are still included in exports
 * with the issue list in the "Data Quality" column for validation purposes.
 */
export function sanitizeProfile(profile: PatientProfile): PatientProfile {
  const allIssues: DataQualityIssue[] = [];

  function apply(field: keyof PatientProfile, maxLen: number, keepNewlines = false): void {
    const rec = profile as unknown as Record<string, unknown>;
    const original = String(rec[field] ?? "");
    const { clean, issues } = sanitizeText(original, { maxLen, field: field as string, keepNewlines });
    rec[field] = clean;
    allIssues.push(...issues);
  }

  apply("name",    100);
  apply("ageBirth", 30);
  apply("phone",   30);
  apply("address", 500);
  apply("job",     100);
  apply("notes",  2000, true);  // textarea: keep newlines

  for (const exam of profile.exams) {
    const r1 = sanitizeText(exam.diagnosis, { maxLen: 500,  field: "exam.diagnosis" });
    const r2 = sanitizeText(exam.note,      { maxLen: 2000, field: "exam.note", keepNewlines: true });
    exam.diagnosis = r1.clean;
    exam.note      = r2.clean;
    allIssues.push(...r1.issues, ...r2.issues);
  }

  for (const f of profile.attachedFiles) {
    const r = sanitizeText(f.title, { maxLen: 200, field: "file.title" });
    f.title = r.clean;
    allIssues.push(...r.issues);
  }

  profile.qualityIssues = allIssues;
  return profile;
}

// ── BN code collection ─────────────────────────────────────────────────────────

/**
 * Navigate to the patient list page, clear date filters, set max page size, scrape pages.
 *
 * @param limit     Cap total BN codes returned.
 * @param fromPage  First list page to include (1-based, default: 1).
 * @param toPage    Last list page to include (inclusive, default: all).
 */
export async function collectBnCodes(
  page: Page,
  limit?: number,
  fromPage?: number,
  toPage?: number,
): Promise<string[]> {
  const url = config.vietmis.baseUrl + LIST_PATH;
  logger.info(SVC, `Loading patient list: ${url}`);
  await page.goto(url, { waitUntil: "networkidle" });
  await clearDateRange(page);
  await setMaxPageSize(page, SVC);

  const totalPages = await getPageCount(page);
  const from = Math.max(1, fromPage ?? 1);
  const to   = Math.min(totalPages, toPage ?? totalPages);
  logger.info(SVC, `Patient list: ${totalPages} total page(s), collecting pages ${from}–${to}`);

  const codes = new Set<string>();

  const extractBnFromRows = (rows: string[][]): string[] =>
    rows.flatMap((row) => row.flatMap((cell) => {
      const m = cell.trim().match(/^(BN\d+)$/);
      return m ? [m[1]] : [];
    }));

  for (let p = from; p <= to; p++) {
    if (limit && codes.size >= limit) {
      logger.info(SVC, `Reached limit ${limit} at page ${p - 1}, stopping pagination`);
      break;
    }

    try {
      if (p > 1) {
        await goToPage(page, p);
        await page.waitForTimeout(100);
      }

      const rows      = await extractTableRows(page);
      const pageCodes = extractBnFromRows(rows);
      const before    = codes.size;
      pageCodes.forEach((c) => codes.add(c));
      const newCount  = codes.size - before;
      const firstCode = pageCodes[0] || "(none)";

      logger.info(SVC, `Page ${p}/${totalPages}: ${pageCodes.length} rows, ${newCount} new codes, first=${firstCode} (total: ${codes.size})`);
    } catch (err) {
      logger.warn(SVC, `Page ${p}/${totalPages}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const result = limit ? Array.from(codes).slice(0, limit) : Array.from(codes);
  logger.info(SVC, `Total BN codes collected: ${result.length}`);
  return result;
}

// ── Structured patient list row ────────────────────────────────────────────────

export type PatientListRow = {
  code:             string;  // BN260225002
  createdDateRaw:   string;  // "25/02/2026" — Ngày tạo, "" if unknown
  lastExamDateRaw:  string;  // "25/02/2026" — Ngày khám gần nhất, "" if none
  lastDiagnosisRaw?: string; // "Chẩn đoán" from patient list when that column exists
  nameRaw?:          string; // "Họ tên" — full name from list page
  phoneRaw?:         string; // "Điện thoại" — raw phone from list page
  genderRaw?:        string; // "Giới tính" — e.g. "Nam" / "Nữ"
  ageBirthRaw?:      string; // "Tuổi" — age or birth year
};

/**
 * Like collectBnCodes but returns full structured rows including date columns.
 * Uses extractTableHeaders to find "Ngày tạo" (col 7) and "Ngày khám" (col 8)
 * by label — gracefully falls back to empty strings if headers shift.
 */
export async function collectPatientListRows(
  page: Page,
  limit?: number,
  fromPage?: number,
  toPage?: number,
): Promise<PatientListRow[]> {
  const url = config.vietmis.baseUrl + LIST_PATH;
  logger.info(SVC, `Loading patient list (structured): ${url}`);
  await page.goto(url, { waitUntil: "networkidle" });
  await clearDateRange(page);
  await sortByCreatedDateDesc(page, SVC);
  await setMaxPageSize(page, SVC);

  const totalPages = await getPageCount(page);
  const from = Math.max(1, fromPage ?? 1);
  const to   = Math.min(totalPages, toPage ?? totalPages);
  logger.info(SVC, `Patient list: ${totalPages} total page(s), collecting pages ${from}–${to}`);

  // Detect column indices from headers once (they don't change across pages)
  const headers      = await extractTableHeaders(page);
  const createdIdx   = headers.findIndex((h: string) => h.includes("Ngày tạo"));
  const examIdx      = headers.findIndex((h: string) => h.includes("Ngày khám"));
  const diagnosisIdx = headers.findIndex((h: string) => /chẩn đoán|chuẩn đoán/i.test(h));
  const nameIdx      = headers.findIndex((h: string) => h.includes("Họ tên"));
  const phoneIdx     = headers.findIndex((h: string) => h.includes("Điện thoại"));
  const genderIdx    = headers.findIndex((h: string) => h.includes("Giới tính"));
  const ageBirthIdx  = headers.findIndex((h: string) => h.includes("Tuổi"));
  logger.info(SVC, `Column indices — "Ngày tạo": ${createdIdx}, "Ngày khám": ${examIdx}, "Chẩn đoán": ${diagnosisIdx}, "Họ tên": ${nameIdx}, "Điện thoại": ${phoneIdx}, "Giới tính": ${genderIdx}, "Tuổi": ${ageBirthIdx}`);

  const seen = new Map<string, PatientListRow>();

  for (let p = from; p <= to; p++) {
    if (limit && seen.size >= limit) {
      logger.info(SVC, `Reached limit ${limit} at page ${p - 1}, stopping`);
      break;
    }

    try {
      if (p > 1) {
        await goToPage(page, p);
        await page.waitForTimeout(100);
      }

      const rows = await extractTableRows(page);
      let newCount = 0;
      let skippedCount = 0;
      for (const row of rows) {
        const code = row.find((c) => isValidPatientCode(c.trim()))?.trim() ?? "";
        if (!code) { skippedCount++; continue; }
        if (seen.has(code)) continue;
        seen.set(code, {
          code,
          createdDateRaw:   createdIdx   >= 0 ? (row[createdIdx]   ?? "").trim() : "",
          lastExamDateRaw:  examIdx      >= 0 ? (row[examIdx]      ?? "").trim() : "",
          lastDiagnosisRaw: diagnosisIdx >= 0 ? (row[diagnosisIdx] ?? "").trim() : "",
          nameRaw:          nameIdx      >= 0 ? (row[nameIdx]      ?? "").trim() : "",
          phoneRaw:         phoneIdx     >= 0 ? (row[phoneIdx]     ?? "").trim() : "",
          genderRaw:        genderIdx    >= 0 ? (row[genderIdx]    ?? "").trim() : "",
          ageBirthRaw:      ageBirthIdx  >= 0 ? (row[ageBirthIdx]  ?? "").trim() : "",
        });
        newCount++;
      }
      if (skippedCount > 0) {
        logger.warn(SVC, `Page ${p}: skipped ${skippedCount} row(s) with no valid BN code`);
      }
      logger.info(SVC, `Page ${p}/${totalPages}: ${rows.length} rows, ${newCount} new codes (total: ${seen.size})`);
    } catch (err) {
      logger.warn(SVC, `Page ${p} error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const result = limit ? Array.from(seen.values()).slice(0, limit) : Array.from(seen.values());
  logger.info(SVC, `Total patient list rows collected: ${result.length}`);
  return result;
}

// ── Patient profile scraper ────────────────────────────────────────────────────

/**
 * Scrape a single /patient/{BN...} page.
 *
 * HTML structure for info fields (3-column — confirmed from live data):
 *   <tr><td>Họ tên</td><td>:</td><td>Nguyễn Văn An</td></tr>
 *
 * The value is always in tds[2] (not tds[1] which is the ":" separator).
 * Falls back to tds[1] when only 2 columns exist.
 *
 * Returns unsanitized raw data — call sanitizeProfile() before any export or DB write.
 */
export async function scrapePatientProfile(page: Page, patientId: string): Promise<PatientProfile> {
  const html = await fetchPatientProfileHtml(page, patientId);
  return parsePatientProfileHtml(html, patientId);
}

// ── Console debug printer ──────────────────────────────────────────────────────

export function printProfile(profile: PatientProfile): void {
  const line = "═".repeat(60);
  console.log(`\n${line}`);
  console.log(`  ${profile.patientId}  —  ${profile.name || "(no name)"}`);
  console.log(line);
  console.log(`  Tuổi/Năm sinh  : ${profile.ageBirth || "(empty)"}`);
  console.log(`  Giới tính      : ${profile.gender || "(empty)"}`);
  console.log(`  Điện thoại     : ${profile.phone || "(empty)"}`);
  console.log(`  Địa chỉ        : ${profile.address || "(empty)"}`);
  console.log(`  Nghề nghiệp    : ${profile.job || "(empty)"}`);
  console.log(`  Ghi chú        : ${profile.notes ? profile.notes.slice(0, 80).replace(/\n/g, "↵") + (profile.notes.length > 80 ? "…" : "") : "(none)"}`);
  console.log(`  Ảnh (URL)      : ${profile.imageUrl || "(none)"}`);
  console.log(`  Files (${profile.attachedFiles.length}):`);
  if (profile.attachedFiles.length === 0) {
    console.log("    (none)");
  } else {
    profile.attachedFiles.forEach((f) => {
      console.log(`    ${f.date.padEnd(12)}  [${f.fileType || "?"}]  "${f.title}"`);
      if (f.downloadPath) {
        console.log(`                  → ${f.downloadPath.slice(0, 80)}`);
      }
    });
  }
  console.log(`  Exams (${profile.exams.length}):`);
  if (profile.exams.length === 0) {
    console.log("    (none)");
  } else {
    profile.exams.forEach((e, i) => {
      console.log(
        `    [${String(i + 1).padStart(2, "0")}] ${e.date.padEnd(12)}  ${e.prescriptionId.padEnd(14)}  ${e.diagnosis.substring(0, 50).padEnd(50)}  → ${e.revisitDate}`,
      );
    });
  }
  if (profile.qualityIssues.length > 0) {
    console.log(`  ⚠ Data Quality (${profile.qualityIssues.length} issue(s)):`);
    profile.qualityIssues.forEach((q) => {
      console.log(`    [${q.field}] ${q.issue}${q.original ? `  orig: "${q.original}"` : ""}`);
    });
  }
  console.log("");
}

// ── File attachment downloader ─────────────────────────────────────────────────

/**
 * Download a single patient-attached file using the authenticated browser session.
 *
 * The `downloadPath` comes from the `data-v` attribute in the "File liên quan" table:
 *   /Pages/Download.aspx?f=<encoded-token>&open=1
 *
 * Files are saved to: exports/files/{patientId}/{index+1:02d}-{safe-title}.{ext}
 * Returns the local filename on success, empty string on any failure (never throws).
 */
export async function downloadAttachedFile(
  context: BrowserContext,
  file: FileAttachment,
  patientId: string,
  index: number,
  destDir?: string,
): Promise<string> {
  if (!file.downloadPath) return "";

  const filesDir = path.join(destDir ?? EXPORTS_DIR, "files", patientId);
  await fs.mkdir(filesDir, { recursive: true });

  const ext = file.fileType || "bin";
  // Safe filename: keep ASCII word chars + Vietnamese Unicode range, replace rest with _
  const safeTitle = file.title
    .replace(/[^\w\u00C0-\u024F\u1E00-\u1EFF\s-]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 60);
  const localFilename = `${String(index + 1).padStart(2, "0")}-${safeTitle}.${ext}`;
  const localPath = path.join(filesDir, localFilename);

  // Strip &open=... browser-hint param — not needed for programmatic download
  const cleanPath = file.downloadPath.replace(/[&?]open=\d+/g, "").replace(/\?&/, "?");
  const downloadUrl = config.vietmis.baseUrl + cleanPath;

  try {
    const response = await context.request.get(downloadUrl);
    if (!response.ok()) {
      logger.warn(SVC, `File download HTTP ${response.status()} for ${patientId}/${localFilename}`);
      return "";
    }
    await fs.writeFile(localPath, await response.body());
    logger.info(SVC, `File saved: ${path.relative(process.cwd(), localPath)}`);
    return localFilename;
  } catch (err) {
    logger.warn(SVC, `File download failed for ${patientId}/${localFilename}: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
}

// ── Image downloader ───────────────────────────────────────────────────────────

export async function downloadImage(
  context: BrowserContext,
  imageUrl: string,
  patientId: string,
  destDir?: string,
): Promise<string> {
  if (!imageUrl) return "";

  const imagesDir = path.join(destDir ?? EXPORTS_DIR, "images");
  await fs.mkdir(imagesDir, { recursive: true });

  const localFilename = `${patientId}.jpg`;
  const localPath = path.join(imagesDir, localFilename);

  try {
    const response = await context.request.get(imageUrl);
    if (!response.ok()) {
      logger.warn(SVC, `Image download HTTP ${response.status()} for ${patientId}`);
      return "";
    }
    await fs.writeFile(localPath, await response.body());
    return localFilename;
  } catch (err) {
    logger.warn(SVC, `Image download failed for ${patientId}: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
}


// ── Shared arg parser ──────────────────────────────────────────────────────────

function parseArgs(): Record<string, string> {
  return Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );
}

// ── Debug action (console only, no Excel) ─────────────────────────────────────

export async function crawlerPatientDetailDebug(): Promise<void> {
  const args = parseArgs();
  const codes = args.codes
    ? args.codes.split(",").map((c) => c.trim()).filter(Boolean)
    : [];

  if (codes.length === 0) {
    console.error("[debug-patient-details] --codes= is required for debug mode");
    console.error("  Example: npm run crawler -- --action=debug-patient-details --codes=BN990000005");
    process.exit(1);
  }

  logger.info(SVC, `Debug scrape: ${codes.join(", ")}`);

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  for (const patientId of codes) {
    try {
      const raw = await scrapePatientProfile(page, patientId);
      const profile = sanitizeProfile(raw);

      if (profile.qualityIssues.length > 0) {
        logger.warn(SVC, `[FAULTY] ${profile.patientId}: ${profile.qualityIssues.map((q) => q.issue).join(", ")}`);
      }

      printProfile(profile);
    } catch (err) {
      console.error(`[${patientId}] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  await closeBrowser();
}

