/**
 * xlsx-writer.ts — Shared utility for writing scraped/exported data to .xlsx files.
 *
 * Each output file gets:
 *   - "Data" sheet with headers + rows
 *   - "Metadata" sheet with source URL, export date, row count, duration
 *
 * All output goes to backend/exports/ (gitignored).
 */

import ExcelJS from "exceljs";
import fs from "fs/promises";
import path from "path";

const EXPORTS_DIR = path.resolve("exports");

export interface XlsxMeta {
  sourceUrl: string;
  rowCount: number;
  durationMs: number;
  /** If true, write to `{name}.xlsx` (no timestamp), overwriting any existing file. */
  overwrite?: boolean;
}

/**
 * Write rows to a .xlsx file with a metadata sheet.
 * Returns the absolute file path of the created file.
 */
export async function writeXlsx(
  name: string,
  headers: string[],
  rows: string[][],
  meta: XlsxMeta,
): Promise<string> {
  await fs.mkdir(EXPORTS_DIR, { recursive: true });

  const now = new Date();
  let filepath: string;
  if (meta.overwrite) {
    filepath = path.join(EXPORTS_DIR, `${name}.xlsx`);
  } else {
    const ts = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0"),
      "-",
      String(now.getHours()).padStart(2, "0"),
      String(now.getMinutes()).padStart(2, "0"),
    ].join("");
    filepath = path.join(EXPORTS_DIR, `${name}-${ts}.xlsx`);
  }

  const wb = new ExcelJS.Workbook();

  // Data sheet
  const ws = wb.addWorksheet("Data");
  ws.addRow(headers);
  for (const row of rows) ws.addRow(row);
  ws.getRow(1).font = { bold: true };

  // Metadata sheet
  const ms = wb.addWorksheet("Metadata");
  ms.addRow(["Source URL", meta.sourceUrl]);
  ms.addRow(["Export Date", now.toISOString()]);
  ms.addRow(["Row Count", String(meta.rowCount)]);
  ms.addRow(["Duration (ms)", String(meta.durationMs)]);
  ms.addRow(["Headers", headers.join(", ")]);

  await wb.xlsx.writeFile(filepath);
  return filepath;
}

/**
 * Parse an HTML string containing a <table> and return headers + rows.
 * Handles simple HTML tables as exported by vietmis.vn (HTML-as-xls format).
 */
export function parseHtmlTable(html: string): { headers: string[]; rows: string[][] } {
  const headers: string[] = [];
  const rows: string[][] = [];

  // Find the largest table (most rows)
  const tables = html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi);
  let bestTable = "";
  let bestRowCount = 0;

  for (const m of tables) {
    const trCount = (m[1].match(/<tr[\s>]/gi) || []).length;
    if (trCount > bestRowCount) {
      bestRowCount = trCount;
      bestTable = m[1];
    }
  }

  if (!bestTable) return { headers, rows };

  // Extract all <tr> blocks
  const trs = [...bestTable.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];

  for (let i = 0; i < trs.length; i++) {
    const cellMatches = [...trs[i][1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)];
    const cells = cellMatches.map((c) =>
      c[1]
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/<[^>]+>/g, "")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .trim(),
    );

    if (cells.length === 0) continue;

    if (i === 0) {
      headers.push(...cells);
    } else {
      rows.push(cells);
    }
  }

  return { headers, rows };
}

/**
 * Decode a Buffer that might be UTF-8 or UTF-16 LE encoded.
 * Strips BOM if present.
 */
export function decodeExportBuffer(buf: Buffer): string {
  // UTF-16 LE BOM
  if (buf[0] === 0xFF && buf[1] === 0xFE) {
    return buf.toString("utf16le").replace(/^\uFEFF/, "");
  }
  // UTF-8 (with or without BOM)
  return buf.toString("utf-8").replace(/^\uFEFF/, "");
}

/**
 * Detect if a buffer contains HTML content (HTML-as-xls) vs real binary Excel.
 * Real .xls starts with 0xD0 0xCF (BIFF), real .xlsx starts with 0x50 0x4B (ZIP).
 */
export function isHtmlContent(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  // UTF-8 BOM + '<'
  if (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return buf[3] === 0x3C;
  // UTF-16 LE BOM + '<' (0x3C 0x00)
  if (buf[0] === 0xFF && buf[1] === 0xFE) return buf[2] === 0x3C;
  // No BOM, starts with '<'
  return buf[0] === 0x3C;
}
