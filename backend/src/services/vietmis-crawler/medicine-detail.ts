/**
 * medicine-detail.ts — Scrape medicine detail pages via GET.
 *
 * URL pattern: /_a1_1-117_2-1_3-1_14-drugadm_4-{medicineId}.html
 *
 * The page loads the edit form for a single medicine record. Fields are
 * extracted from input elements identified by data-f attribute selectors.
 *
 * Fields extracted:
 *   Code, Tên thuốc, Đơn vị, Quy cách, Giá bán, Giá nhập,
 *   Cách dùng, Số lượng mặc định /ngày, Danh mục (text + value)
 *
 * Pure scraping — no DB imports. Called by crawler/medicines.ts.
 */

import { load } from "cheerio";
import type { Page } from "playwright";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import type { CrawlerMedicineDetail } from "../../shared/schema";

const SVC = "medicine-detail";

const DETAIL_PATH_PREFIX = "/_a1_1-117_2-1_3-1_14-drugadm_4-";

// ── Login detection ────────────────────────────────────────────────────────────

function isLikelyLoginHtml(html: string): boolean {
  const lowered = html.toLowerCase();
  return (
    lowered.includes("a_login_username") ||
    lowered.includes("a_login_password") ||
    lowered.includes("quên mật khẩu") ||
    lowered.includes("tên đăng nhập")
  );
}

// ── Fetch ──────────────────────────────────────────────────────────────────────

export async function fetchMedicineDetailHtml(
  page: Page,
  medicineId: number,
): Promise<string> {
  const url = `${config.vietmis.baseUrl}${DETAIL_PATH_PREFIX}${medicineId}.html`;
  const response = await page.request.get(url, { timeout: 30000 });

  if (response.status() >= 400) {
    throw new Error(`GET ${url} failed with status ${response.status()}`);
  }

  const html = await response.text();
  if (isLikelyLoginHtml(html)) {
    throw new Error(`GET ${url} returned login page (session expired?)`);
  }

  return html;
}

// ── Parse ──────────────────────────────────────────────────────────────────────

/**
 * Parse medicine detail HTML (the edit form fragment or full page).
 *
 * Works for both:
 *   - drug_body_edit.html  (AJAX fragment — starts at <noscript>)
 *   - drug_edit_sample.html (full page with <html>/<head>)
 *
 * Field selectors use data-f attributes which are stable across site versions.
 */
export function parseMedicineDetailHtml(html: string): CrawlerMedicineDetail {
  const $ = load(html);

  function fieldVal(dataF: string): string {
    const el = $(`[data-f="${dataF}"] input`).first();
    const raw = el.attr("value") ?? el.val() ?? "";
    return (Array.isArray(raw) ? raw[0] ?? "" : raw).trim();
  }

  // Medicine ID from hidden field — cross-check
  const hiddenId = $("#ucDMDataManager2_Edit1_hdf_ID").attr("value") ?? "";
  const medicineId = Number.parseInt(hiddenId, 10);
  if (!Number.isFinite(medicineId) || medicineId <= 0) {
    throw new Error(
      `parseMedicineDetailHtml: could not extract medicine ID from hidden field (got "${hiddenId}")`,
    );
  }

  // Category: selected option from the <select>
  const categorySelect = $('[data-f="dmi_drug_catid"] select');
  const selectedOption = categorySelect.find("option[selected]");
  const rawCatId = selectedOption.attr("value") ?? selectedOption.val() ?? "";
  const categoryId   = (Array.isArray(rawCatId) ? rawCatId[0] ?? "" : rawCatId).trim();
  const categoryText = selectedOption.text().trim();

  return {
    medicineId,
    code:             fieldVal("dmi_drug_code2"),
    medName:          fieldVal("dmi_drug_name"),
    unit:             fieldVal("dmi_drug_unit"),
    packagingNote:    fieldVal("dmi_drug_quycach"),
    sellPrice:        fieldVal("dmi_drug_giaban"),
    inputPrice:       fieldVal("dmi_drug_gianhap"),
    howToUse:         fieldVal("dmi_drug_cachdung"),
    defaultQtyPerDay: fieldVal("dmi_drug_soluongmoingay"),
    category:         categoryText,
    categoryId,
  };
}

// ── Combined scraper ───────────────────────────────────────────────────────────

export async function scrapeMedicineDetail(
  page: Page,
  medicineId: number,
): Promise<CrawlerMedicineDetail> {
  logger.info(SVC, `Fetching detail for medicine ${medicineId}`);
  const html = await fetchMedicineDetailHtml(page, medicineId);
  return parseMedicineDetailHtml(html);
}
