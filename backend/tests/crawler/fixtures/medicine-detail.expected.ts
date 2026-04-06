/**
 * medicine-detail.expected.ts — Expected values for medicine detail parser tests.
 *
 * Raw data sourced from drug_body_edit.html (Ultracet, ID 38).
 *
 * The fixture is a partial assertion shape — only the fields we want
 * to verify. Add more medicine IDs as additional live samples are captured.
 */

import type { CrawlerMedicineDetail } from "../../../../src/shared/schema";

/** Partial assertion shape for medicine detail. */
export type ExpectedMedicineDetail = Partial<CrawlerMedicineDetail>;

export const EXPECTED: Record<number, ExpectedMedicineDetail> = {

  /**
   * Medicine 38 — Ultracet (anti-inflammatory category).
   *
   * Raw data from drug_body_edit.html (captured 2025):
   *   Tên thuốc:   Ultracet
   *   Đơn vị:      Viên
   *   Quy cách:    (empty)
   *   Giá bán:     9500.0000
   *   Giá nhập:    9500.0000
   *   Cách dùng:   Sáng: 1 viên - Chiều 1 viên
   *   Số lượng /ngày: 0
   *   Danh mục:    KHÁNG VIÊM (id: 12)
   */
  38: {
    medicineId:       38,
    code:             "",
    medName:          "Ultracet",
    unit:             "Viên",
    packagingNote:    "",
    sellPrice:        "9500.0000",
    inputPrice:       "9500.0000",
    howToUse:         "Sáng: 1 viên - Chiều 1 viên",
    defaultQtyPerDay: "0",
    category:         "KHÁNG VIÊM",
    categoryId:       "12",
  },
};
