/**
 * Fixture constants for patient BN260225002 — Phong Kham Co Xuong Khop test patient.
 * This patient exists on both the vietmis crawler database and vietmis.vn.
 *
 * Used by:
 *   - tests/unit/workflows/message-formatters.test.ts (unit, no DB)
 *   - tests/integration/workflows/workflow-bn260225002.test.ts (integration)
 */

import type { MedicineRow } from "../../../src/services/workflows/message-formatters";

export const PATIENT_CODE      = "BN260225002";
export const PHONE_NORMALIZED  = "+84900000000";
export const CLIENT_FULL_NAME  = "Bệnh nhân 260225002 (test)";
export const PRESC_CODE_PREFIX = "DT9902"; // safe: real codes use DT{DDMMYY}{seq} e.g. DT260225004
export const COUNTER_KEY       = "test_run_bn260225002_seq"; // clinic_config key for per-run counter

/**
 * Realistic test medicines for an orthopaedic prescription.
 * Used in seed + formatter unit tests.
 */
export const TEST_EXAM_MEDICINES: MedicineRow[] = [
  { name: "Meloxicam 7.5mg",    quantity: 10, unit: "viên", usage: "1 viên/ngày sau ăn" },
  { name: "Glucosamin 500mg",   quantity: 30, unit: "viên", usage: "2 viên/ngày sau ăn" },
  { name: "Vitamin D3 1000IU",  quantity: 20, unit: "viên", usage: "1 viên/ngày"         },
  { name: "Canxi Dạng Sủi",     quantity: 10, unit: "viên", usage: "1 viên/ngày sau ăn" },
];
