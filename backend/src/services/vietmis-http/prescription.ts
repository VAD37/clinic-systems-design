/**
 * prescription.ts — prescription detail + list (with pagination) over HTTP.
 *
 * Detail:  GET /presc/{DT…} → HTML → reuse parsePrescDetailHtml → typed struct.
 * List:    GET the ASP.NET WebForms list page → cheerio-parse rows + the hidden
 *          __VIEWSTATE fields, then POST them back to page N. The viewstate
 *          round-trip replaces the browser's __doPostBack pagination and was
 *          verified live (page 2 returned real rows, no login redirect).
 */

import { load } from "cheerio";
import {
  parsePrescDetailHtml,
  type PrescDetail,
} from "../vietmis-crawler/prescription-detail";
import { parseUint, parseViDate, isValidPrescriptionCode } from "../vietmis-crawler/parse-utils";
import type {
  CrawlerPrescriptionDetail,
  CrawlerMedicineItem,
  CrawlerPrescriptionListRow,
} from "../../shared/schema";
import { httpGetHtml, httpPostForm, type HttpContext } from "./http-client";

export const PRESC_LIST_PATH = "/_a1_1-117_14-presc_2-1.html";

// ── Detail ──────────────────────────────────────────────────────────────────

/** Map the loosely-typed parser output → the shared detail struct.
 *  Mirrors scrapePrescDetailTyped in vietmis-crawler/prescription-detail.ts. */
export function toTypedPrescDetail(raw: PrescDetail, code: string): CrawlerPrescriptionDetail {
  const h = raw.header;
  const get = (...keys: string[]): string => {
    for (const k of keys) {
      const found = Object.keys(h).find((hk) => hk.toLowerCase().includes(k.toLowerCase()));
      if (found) return h[found] ?? "";
    }
    return "";
  };

  const medicines: CrawlerMedicineItem[] = raw.medicineRows.map((row) => ({
    medicineIdRaw: row[0] ?? "",
    medicineId: parseUint(row[0] ?? ""),
    name: row[1] ?? "",
    quantity: parseUint(row[2] ?? ""),
    unit: row[3] ?? "",
    usage: row[4] ?? "",
  }));

  return {
    prescriptionCode: code,
    reasonForVisit: get("lý do", "ly do", "lý do khám"),
    diagnosis: get("chẩn đoán", "chan doan", "diagnosis"),
    revisitDateRaw: (raw.header["Ngày tái khám"] ?? "").trim(),
    doctorName: get("bác sĩ", "bs", "doctor"),
    medicines,
  };
}

/** Fetch + parse a prescription detail page as the shared schema type. */
export async function fetchPrescriptionDetail(
  ctx: HttpContext,
  code: string,
): Promise<CrawlerPrescriptionDetail> {
  const html = await httpGetHtml(ctx, `/presc/${code}`);
  return toTypedPrescDetail(parsePrescDetailHtml(html), code);
}

// ── List + pagination ─────────────────────────────────────────────────────────

/** Pure parser: prescription list-page HTML → typed rows (invalid codes dropped).
 *  cheerio port of extractPrescriptionListRows (which runs page.evaluate). */
export function parsePrescriptionListHtml(html: string): CrawlerPrescriptionListRow[] {
  const $ = load(html);
  const rows: CrawlerPrescriptionListRow[] = [];

  $("table tbody tr[data-v]").each((_i, tr) => {
    const $tr = $(tr);
    const rowId = $tr.attr("data-v") ?? "";
    const tds = $tr.find("td");
    if (tds.length < 8) return;
    const cell = (i: number): string => tds.eq(i).text().trim();

    // Bệnh nhân cell (td[3]):
    //   <b>Name</b> &nbsp; − Mã: BN…<br>(Nam - 103)
    const $patient = tds.eq(3);
    const name = $patient.find("b").first().text().trim();
    const full = $patient.text().replace(/ /g, " ");
    const codeMatch = full.match(/Mã:\s*(BN\d{9,})/);
    const patientCode = codeMatch ? codeMatch[1] : "";
    const genderAge = full.match(/\(([^()]*)\)\s*$/);
    let genderRaw = "";
    let ageRaw = "";
    if (genderAge) {
      const parts = genderAge[1].split(/\s*[-–]\s*/);
      genderRaw = (parts[0] ?? "").trim();
      ageRaw = (parts[1] ?? "").trim();
    }

    const createdDateRaw = cell(7);
    rows.push({
      rowId,
      prescriptionCode: cell(2),
      patient: { name, patientCode, genderRaw, ageRaw },
      diagnosis: cell(4),
      revisitDateRaw: cell(5),
      doctorName: cell(6),
      createdDateRaw,
      createdAt: parseViDate(createdDateRaw),
    });
  });

  return rows.filter((r) => isValidPrescriptionCode(r.prescriptionCode));
}

function extractHiddenFields(html: string): Record<string, string> {
  const $ = load(html);
  const hidden: Record<string, string> = {};
  $("input[type=hidden]").each((_i, el) => {
    const name = $(el).attr("name");
    if (name) hidden[name] = $(el).attr("value") ?? "";
  });
  return hidden;
}

export interface PrescriptionListPage {
  rows: CrawlerPrescriptionListRow[];
  /** Hidden WebForms fields (__VIEWSTATE etc.) needed to POST the next page. */
  hidden: Record<string, string>;
  pageNum: number;
}

/** Fetch list page 1 and capture the viewstate needed for pagination. */
export async function fetchPrescriptionListFirstPage(
  ctx: HttpContext,
  listPath: string = PRESC_LIST_PATH,
): Promise<PrescriptionListPage> {
  const html = await httpGetHtml(ctx, listPath);
  return { rows: parsePrescriptionListHtml(html), hidden: extractHiddenFields(html), pageNum: 1 };
}

/** POST the WebForms pagination postback for `pageNum`, using `prev`'s viewstate. */
export async function fetchPrescriptionListNextPage(
  ctx: HttpContext,
  prev: PrescriptionListPage,
  pageNum: number,
  listPath: string = PRESC_LIST_PATH,
): Promise<PrescriptionListPage> {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(prev.hidden)) form.set(k, v);
  form.set("__EVENTTARGET", "ucDMDataManager2$Paging21$btn_Go");
  form.set("__EVENTARGUMENT", "");
  form.set("ucDMDataManager2$Paging21$txt_PageIndex", String(pageNum));

  const html = await httpPostForm(ctx, listPath, form);
  return { rows: parsePrescriptionListHtml(html), hidden: extractHiddenFields(html), pageNum };
}
