/**
 * prescription-detail.expected.ts — Expected values for prescription detail scraper tests.
 *
 * CLI:
 *   npx ts-node --transpile-only src/services/crawler/integration/run-prescription-test.ts --id=DT260225004
 *   npx ts-node --transpile-only src/services/crawler/integration/run-prescription-test.ts
 */

/** Partial assertion shape for a prescription. */
export type ExpectedPrescription = {
  /** Header fields from the info table */
  patientName?:  string;
  phone?:        string;
  diagnosis?:    string;
  revisitDate?:  string;
  doctor?:       string;
  /** Medicine row assertions */
  medicineCount?: number;                // detail.medicineRows.length
  firstMedicineName?: string;            // medicineRows[0][1]
  firstMedicineQty?:  string;            // medicineRows[0][2]
  firstMedicineUnit?: string;            // medicineRows[0][3]
  firstMedicineUsage?: string;           // medicineRows[0][4]
};

export const EXPECTED: Record<string, ExpectedPrescription> = {

  /**
   * DT260225004 — Default smoke-test prescription (belongs to BN260225002).
   *
   * Raw data from DT260225004.html (2026-03-25):
   *   Họ tên:      Test tên ()!@
   *   Điện thoại:  +84 0900000000
   *   Chẩn đoán:   test
   *   Medicine 1:  Joint Fomula Adnance (BLACKMORE) | 1 Chai | Sáng: 01 viên, Chiều: 01 viên - Sau ăn
   */
  DT260225004: {
    patientName:        "Test tên ()!@",
    phone:              "+84 0900000000",
    diagnosis:          "test",
    medicineCount:      1,
    firstMedicineName:  "Joint Fomula Adnance (BLACKMORE)",
    firstMedicineQty:   "1",
    firstMedicineUnit:  "Chai",
    firstMedicineUsage: "Sáng: 01 viên, Chiều: 01 viên - Sau ăn",
  },

};
