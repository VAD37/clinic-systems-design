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

/**
 * Serialize EVERY successful control in #aspnetForm the way a browser would —
 * hidden + text inputs, checked checkboxes/radios, selected <option>, textareas.
 * Submit/button/image/file inputs are excluded (a postback adds exactly the one
 * button it "clicked").
 *
 * Why this exists: extractHiddenFields captures only `type=hidden`, so it DROPS
 * the page-size <select> (`ddl_PageSize`) and the date `dp_` text inputs. A
 * pagination postback built from hidden-only fields therefore silently reverts
 * page size to the default (20) and loses the active date filter. Serializing
 * the whole form preserves both across pages — required for the all-dates drain.
 */
export function serializeListForm(html: string): URLSearchParams {
  const $ = load(html);
  const form = new URLSearchParams();
  $("#aspnetForm [name]").each((_i, el) => {
    const $el = $(el);
    const name = $el.attr("name");
    if (!name) return;
    const tag = (el as { tagName?: string }).tagName?.toLowerCase();
    if (tag === "input") {
      const type = ($el.attr("type") ?? "text").toLowerCase();
      if (type === "submit" || type === "button" || type === "image" || type === "file") return;
      if (type === "checkbox" || type === "radio") {
        if ($el.attr("checked") !== undefined) form.append(name, $el.attr("value") ?? "on");
        return;
      }
      form.append(name, $el.attr("value") ?? "");
    } else if (tag === "select") {
      const sel =
        $el.find("option[selected]").attr("value") ?? $el.find("option").first().attr("value") ?? "";
      form.append(name, sel);
    } else if (tag === "textarea") {
      form.append(name, $el.text() ?? "");
    }
  });
  return form;
}

export interface PrescriptionListPage {
  rows: CrawlerPrescriptionListRow[];
  /** Hidden WebForms fields (__VIEWSTATE etc.) needed to POST the next page. */
  hidden: Record<string, string>;
  /** FULL serialized #aspnetForm (all successful controls) — used for the next
   *  postback so page size + the active date filter survive pagination. */
  form: URLSearchParams;
  pageNum: number;
}

// The prescription list defaults to a ~5-day date filter, so a plain GET only
// ever exposes the most recent handful of rows. To crawl the entire history we
// submit the site's own "search" with a wide date range + the max page size.
const PRESC_ALL_DATES_FROM = "1/1/2000"; // predates any vietmis data (d/m/yyyy)
const PRESC_MAX_PAGE_SIZE = "200"; // the largest option the page-size <select> offers

/** Today's date in Vietnam time (UTC+7) as d/m/yyyy with no leading zeros —
 *  the format the list's datepicker inputs use. */
function vnTodayDmy(): string {
  const vn = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return `${vn.getUTCDate()}/${vn.getUTCMonth() + 1}/${vn.getUTCFullYear()}`;
}

/** Fetch list page 1 and capture the viewstate needed for pagination. */
export async function fetchPrescriptionListFirstPage(
  ctx: HttpContext,
  listPath: string = PRESC_LIST_PATH,
): Promise<PrescriptionListPage> {
  const html = await httpGetHtml(ctx, listPath);
  return {
    rows: parsePrescriptionListHtml(html),
    hidden: extractHiddenFields(html),
    form: serializeListForm(html),
    pageNum: 1,
  };
}

/**
 * Establish the "all dates" view and return its first page. GETs the list to
 * capture a fresh viewstate, then POSTs the site's search form with a wide date
 * range (1/1/2000 → today) and the max page size, so the server switches from
 * its default ~5-day window to the full history. Subsequent pages are fetched
 * with fetchPrescriptionListNextPage, which preserves the filter + page size via
 * the full serialized form.
 */
export async function fetchPrescriptionListAllDatesFirstPage(
  ctx: HttpContext,
  opts: { from?: string; to?: string; pageSize?: string; listPath?: string } = {},
): Promise<PrescriptionListPage> {
  const listPath = opts.listPath ?? PRESC_LIST_PATH;
  const seedHtml = await httpGetHtml(ctx, listPath);
  const form = serializeListForm(seedHtml);
  form.set("__EVENTTARGET", "");
  form.set("__EVENTARGUMENT", "");
  form.set("dp_ucDMDataManager2_Search1", opts.from ?? PRESC_ALL_DATES_FROM);
  form.set("dp_ucDMDataManager2_Search12", opts.to ?? vnTodayDmy());
  form.set("ucDMDataManager2$Search1$btn_Search", "Tìm kiếm");
  form.set("ucDMDataManager2$Paging21$ddl_PageSize", opts.pageSize ?? PRESC_MAX_PAGE_SIZE);
  form.set("ucDMDataManager2$Paging21$hdf_OldPageSize", "20");
  form.set("ucDMDataManager2$Paging21$txt_PageIndex", "1");

  const html = await httpPostForm(ctx, listPath, form);
  return {
    rows: parsePrescriptionListHtml(html),
    hidden: extractHiddenFields(html),
    form: serializeListForm(html),
    pageNum: 1,
  };
}

/** POST the WebForms pagination postback for `pageNum`, using `prev`'s FULL form
 *  (viewstate + page size + active date filter — not just hidden fields). */
export async function fetchPrescriptionListNextPage(
  ctx: HttpContext,
  prev: PrescriptionListPage,
  pageNum: number,
  listPath: string = PRESC_LIST_PATH,
): Promise<PrescriptionListPage> {
  const form = new URLSearchParams(prev.form); // clone: preserves ddl_PageSize + dp_ dates
  form.set("__EVENTTARGET", "ucDMDataManager2$Paging21$btn_Go");
  form.set("__EVENTARGUMENT", "");
  form.set("ucDMDataManager2$Paging21$txt_PageIndex", String(pageNum));

  const html = await httpPostForm(ctx, listPath, form);
  return {
    rows: parsePrescriptionListHtml(html),
    hidden: extractHiddenFields(html),
    form: serializeListForm(html),
    pageNum,
  };
}
