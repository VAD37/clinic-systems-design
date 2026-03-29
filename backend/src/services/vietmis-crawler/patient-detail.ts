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

import ExcelJS from "exceljs";
import fs from "fs/promises";
import path from "path";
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

const SVC = "patient-detail";
const LIST_PATH = "/_a1_1-117_14-patient_2-1.html";
const EXPORTS_DIR = path.resolve("exports");

const OUTPUT_HEADERS = [
  "Mã BN", "Họ tên", "Tuổi/Năm sinh", "Giới tính",
  "Điện thoại", "Địa chỉ", "Nghề nghiệp", "Ghi chú BN", "Ảnh",
  "Ngày khám", "Mã đơn thuốc", "Chẩn đoán", "Lời dặn", "Ngày tái khám",
  "Files đính kèm", "Data Quality",
];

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
  const headers    = await extractTableHeaders(page);
  const createdIdx = headers.findIndex((h: string) => h.includes("Ngày tạo"));
  const examIdx    = headers.findIndex((h: string) => h.includes("Ngày khám"));
  logger.info(SVC, `Column indices — "Ngày tạo": ${createdIdx}, "Ngày khám": ${examIdx}`);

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
      for (const row of rows) {
        const code = row.find((c) => /^BN\d+$/.test(c.trim()))?.trim() ?? "";
        if (!code || seen.has(code)) continue;
        seen.set(code, {
          code,
          createdDateRaw:  createdIdx >= 0 ? (row[createdIdx] ?? "").trim() : "",
          lastExamDateRaw: examIdx    >= 0 ? (row[examIdx]    ?? "").trim() : "",
        });
        newCount++;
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
  const url = `${config.vietmis.baseUrl}/patient/${patientId}`;
  await page.goto(url, { waitUntil: "networkidle" });

  return page.evaluate(new Function("patId", `
    var result = {
      patientId: patId,
      name: "", ageBirth: "", gender: "", phone: "", address: "", job: "",
      notes: "",
      imageUrl: "",
      attachedFiles: [],
      exams: [],
      qualityIssues: []
    };

    // ── 1. Patient image ──────────────────────────────────────────────────────
    var imgEl = document.querySelector('img[src*="/_HS_/"]');
    if (imgEl) result.imageUrl = imgEl.src || "";

    // ── 2. Info fields ────────────────────────────────────────────────────────
    // Page uses 3-column rows: <td>Label</td><td>:</td><td>Value</td>
    // Fall back to 2-column: <td>Label</td><td>Value</td>
    var labelMap = {
      "mã số":       "patientId",
      "họ tên":      "name",
      "tuổi":        "ageBirth",
      "năm sinh":    "ageBirth",
      "giới tính":   "gender",
      "điện thoại":  "phone",
      "địa chỉ":     "address",
      "nghề nghiệp": "job"
    };

    var allTrs = document.querySelectorAll("tr");
    for (var i = 0; i < allTrs.length; i++) {
      var tds = allTrs[i].querySelectorAll("td");
      if (tds.length < 2) continue;

      var labelText = (tds[0].textContent || "").replace(/:/g, "").trim().toLowerCase();

      // 3-col: td[0]=label, td[1]=":", td[2]=value
      // 2-col: td[0]=label, td[1]=value
      var rawVal1 = (tds[1].textContent || "").trim();
      var valueText = (tds.length >= 3 && (rawVal1 === ":" || rawVal1 === ""))
        ? (tds[2].textContent || "").trim()
        : rawVal1;

      for (var label in labelMap) {
        if (labelText.indexOf(label) >= 0) {
          var field = labelMap[label];
          if (!result[field]) result[field] = valueText;
          break;
        }
      }
    }

    // Phone fallback: regex search in body text
    if (!result.phone) {
      var bodyText = document.body ? (document.body.innerText || "") : "";
      var pm = bodyText.match(/\\b(0[3-9][0-9]{8})\\b/);
      if (pm) result.phone = pm[1];
    }

    // ── 3. Exam history table ─────────────────────────────────────────────────
    // Find table whose header row contains "Mã đơn thuốc"
    var tables = document.querySelectorAll("table");
    var examTable = null;
    for (var t = 0; t < tables.length; t++) {
      var firstRowCells = tables[t].querySelectorAll("tr:first-child th, tr:first-child td");
      for (var h = 0; h < firstRowCells.length; h++) {
        var ct = (firstRowCells[h].textContent || "").toLowerCase();
        if (ct.indexOf("đơn thuốc") >= 0) { examTable = tables[t]; break; }
      }
      if (examTable) break;
    }

    if (examTable) {
      var headerRow = examTable.querySelector("tr");
      var hCells = headerRow ? headerRow.querySelectorAll("th, td") : [];
      var colDate = 0, colPresc = 1, colDiag = 2, colNote = 3, colRevisit = 4;
      for (var h = 0; h < hCells.length; h++) {
        var ht = (hCells[h].textContent || "").toLowerCase().trim();
        if (ht.indexOf("ngày") >= 0 && colDate === 0 && h > 0) colDate = h;
        else if (ht.indexOf("đơn thuốc") >= 0 || ht.indexOf("mã đơn") >= 0) colPresc = h;
        else if (ht.indexOf("chẩn đoán") >= 0) colDiag = h;
        else if (ht.indexOf("lời dặn") >= 0 || ht.indexOf("ghi chú") >= 0) colNote = h;
        else if (ht.indexOf("tái khám") >= 0) colRevisit = h;
      }

      var dataRows = examTable.querySelectorAll("tbody tr");
      // Fallback: all tr if no tbody
      if (dataRows.length === 0) {
        var allRows = examTable.querySelectorAll("tr");
        dataRows = Array.prototype.slice.call(allRows, 1);
      }
      for (var r = 0; r < dataRows.length; r++) {
        var tds = dataRows[r].querySelectorAll("td");
        if (tds.length < 2) continue;
        var get = function(idx) { return idx < tds.length ? (tds[idx].textContent || "").trim() : ""; };
        var prescId = get(colPresc);
        if (!prescId.match(/^DT/)) continue;
        result.exams.push({
          date:           get(colDate),
          prescriptionId: prescId,
          diagnosis:      get(colDiag),
          note:           get(colNote),
          revisitDate:    get(colRevisit)
        });
      }
    }

    // ── 4. Attached files ("File liên quan") ─────────────────────────────────
    // Find table whose header row contains "Tiêu đề file".
    // The "Xem" column (index 4) has: <div data-v="/Pages/Download.aspx?f=...&open=1" data-e="pdf">
    var fileTable = null;
    for (var t = 0; t < tables.length; t++) {
      var cells = tables[t].querySelectorAll("tr:first-child th, tr:first-child td");
      for (var h = 0; h < cells.length; h++) {
        if ((cells[h].textContent || "").toLowerCase().indexOf("tiêu đề") >= 0) {
          fileTable = tables[t]; break;
        }
      }
      if (fileTable) break;
    }
    if (fileTable) {
      var fileRows = fileTable.querySelectorAll("tbody tr");
      if (fileRows.length === 0) fileRows = Array.prototype.slice.call(fileTable.querySelectorAll("tr"), 1);
      for (var r = 0; r < fileRows.length; r++) {
        var tds = fileRows[r].querySelectorAll("td");
        if (tds.length < 2) continue;
        var g = function(i) { return i < tds.length ? (tds[i].textContent || "").trim() : ""; };
        // Extract download URL from data-v attribute on the view button div (5th column)
        var xemCell = tds.length > 4 ? tds[4] : null;
        var viewDiv = xemCell ? xemCell.querySelector("[data-v]") : null;
        var downloadPath = viewDiv ? (viewDiv.getAttribute("data-v") || "") : "";
        var fileType     = viewDiv ? (viewDiv.getAttribute("data-e") || "") : "";
        result.attachedFiles.push({
          date: g(0), title: g(1), group: g(2), note: g(3),
          downloadPath: downloadPath,
          fileType:     fileType
        });
      }
    }

    // ── 5. Patient notes (optional — rich HTML free-text area after file table) ─
    // Identified by border+border-radius inline style on the containing div.
    // innerText flattens rich HTML to plain text, &nbsp; replaced with space.
    // Returns "" if absent — notes are optional on patient pages.
    var notesText = "";
    try {
      var noteDivs = document.querySelectorAll('div[style*="border-radius"]');
      for (var n = 0; n < noteDivs.length; n++) {
        var inner = (noteDivs[n].innerText || noteDivs[n].textContent || "")
          .replace(/\u00a0/g, " ")
          .trim();
        if (inner.length > 0) { notesText = inner; break; }
      }
    } catch (e) { /* notes optional — silently skip */ }
    result.notes = notesText;

    return result;
  `) as (id: string) => PatientProfile, patientId);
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

// ── Streaming Excel writer ─────────────────────────────────────────────────────

/**
 * Creates a streaming xlsx writer. Rows are committed to disk immediately —
 * memory usage is O(1 patient) regardless of total dataset size.
 *
 * The "Data Quality" column is included for validation purposes.
 * When writing to DB instead of Excel, skip this writer and use toDbInsert() directly.
 */
async function createStreamWriter(filename: string): Promise<{
  addRow: (row: (string | number)[]) => void;
  finish: (meta: { sourceUrl: string; rowCount: number; durationMs: number }) => Promise<void>;
}> {
  await fs.mkdir(EXPORTS_DIR, { recursive: true });

  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ filename, useStyles: true });
  const dataSheet = workbook.addWorksheet("Data");

  const headerRow = dataSheet.addRow(OUTPUT_HEADERS);
  headerRow.font = { bold: true };
  headerRow.commit();

  return {
    addRow(row) {
      dataSheet.addRow(row).commit();
    },
    async finish(meta) {
      dataSheet.commit();

      const metaSheet = workbook.addWorksheet("Metadata");
      metaSheet.addRow(["Source URL", meta.sourceUrl]).commit();
      metaSheet.addRow(["Export Date", new Date().toISOString()]).commit();
      metaSheet.addRow(["Row Count", meta.rowCount]).commit();
      metaSheet.addRow(["Duration (ms)", meta.durationMs]).commit();
      metaSheet.addRow(["Headers", OUTPUT_HEADERS.join(", ")]).commit();
      metaSheet.commit();

      await workbook.commit();
    },
  };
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

// ── Full export action (streaming Excel) ──────────────────────────────────────

export async function crawlerPatientDetail(): Promise<void> {
  const start = Date.now();
  const args = parseArgs();

  const limit = args.limit ? Number.parseInt(args.limit, 10) : null;
  if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) {
    console.error("[scrape-patient-details] --limit must be a positive integer");
    process.exit(1);
  }

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  // ── Collect BN codes ──────────────────────────────────────────────────────
  let codes: string[];
  if (args.codes) {
    codes = args.codes.split(",").map((c) => c.trim()).filter(Boolean);
    logger.info(SVC, `Using ${codes.length} code(s) from --codes`);
    if (limit !== null && codes.length > limit) {
      codes = codes.slice(0, limit);
      logger.info(SVC, `Applied --limit=${limit} to --codes list`);
    }
  } else {
    codes = await collectBnCodes(page, limit ?? undefined);
  }

  if (codes.length === 0) {
    logger.warn(SVC, "No BN codes found.");
    await closeBrowser();
    return;
  }

  logger.info(SVC, `Scraping ${codes.length} patient profile(s)...`);

  // ── Setup streaming writer ────────────────────────────────────────────────
  const filename = limit !== null ? `patients-${limit}.xlsx` : "patient-details.xlsx";
  const filepath = path.join(EXPORTS_DIR, filename);
  const writer = await createStreamWriter(filepath);

  let totalRows = 0;

  // ── Scrape each patient ───────────────────────────────────────────────────
  for (let i = 0; i < codes.length; i++) {
    const patientId = codes[i];
    const t0 = Date.now();

    try {
      const raw = await scrapePatientProfile(page, patientId);
      const profile = sanitizeProfile(raw);

      if (profile.qualityIssues.length > 0) {
        logger.warn(SVC, `[FAULTY] ${profile.patientId}: ${profile.qualityIssues.map((q) => q.issue).join(", ")}`);
      }

      const localImage = profile.imageUrl
        ? await downloadImage(context, profile.imageUrl, patientId)
        : "";

      const qualityNote = profile.qualityIssues.length > 0
        ? profile.qualityIssues.map((q) => `${q.field}:${q.issue}`).join("; ")
        : "";

      const filesSummary = profile.attachedFiles.length > 0
        ? profile.attachedFiles.map((f) => f.title).join("; ")
        : "";

      const base = [
        profile.patientId || patientId,
        profile.name,
        profile.ageBirth,
        profile.gender,
        profile.phone,
        profile.address,
        profile.job,
        profile.notes,
        localImage,
      ];

      if (profile.exams.length === 0) {
        writer.addRow([...base, "", "", "", "", "", filesSummary, qualityNote]);
        totalRows++;
      } else {
        for (let ei = 0; ei < profile.exams.length; ei++) {
          const exam = profile.exams[ei];
          // File summary and quality note only on first exam row
          writer.addRow([
            ...base,
            exam.date, exam.prescriptionId, exam.diagnosis, exam.note, exam.revisitDate,
            ei === 0 ? filesSummary : "",
            ei === 0 ? qualityNote  : "",
          ]);
          totalRows++;
        }
      }

      logger.info(
        SVC,
        `${i + 1}/${codes.length} ${patientId}: name=${profile.name || "—"} phone=${profile.phone || "—"} image=${localImage || "none"} exams=${profile.exams.length} files=${profile.attachedFiles.length} quality=${profile.qualityIssues.length === 0 ? "ok" : profile.qualityIssues.length + " issues"} (${Date.now() - t0}ms)`,
      );
    } catch (err) {
      logger.error(SVC, `Failed: ${patientId}`, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ── Commit Excel file ─────────────────────────────────────────────────────
  const durationMs = Date.now() - start;
  await writer.finish({
    sourceUrl: `${config.vietmis.baseUrl}/patient/{BN...}`,
    rowCount: totalRows,
    durationMs,
  });

  logger.info(SVC, `Done: ${totalRows} rows from ${codes.length} patients → ${filename}`, { durationMs });
  await closeBrowser();
}
