/**
 * patient-detail.expected.ts — Expected values for patient scraper integration tests.
 *
 * Type-checked against PatientProfile — renaming a field here causes a compile error.
 * Use Partial<PatientProfile> fields; undefined means "skip this assertion".
 *
 * hasImage             → imageUrl !== ""
 * hasNotes             → notes.length > 0  (exact content not asserted — rich HTML can change)
 * fileCount            → attachedFiles.length
 * firstFileDownloadPath → attachedFiles[0]?.downloadPath  (token is file-ID-based, not session)
 *
 * ── Test scratch space ────────────────────────────────────────────────────────
 * BN260225002 is the designated test patient for ALL integration and DB unit tests.
 * It is safe to insert, overwrite, update, and delete this patient's data at any time.
 * Do NOT use real patient codes (BN990000005, etc.) as primary test targets — use
 * BN260225002 first, then verify against real patients only for smoke-test confirmation.
 *
 * CLI:
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-patient-test.ts --id=BN260225002
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-patient-test.ts
 */

import type { PatientProfile } from "../patient-detail";

/** Partial assertion shape. Fields set to undefined are not checked. */
export type ExpectedPatient = Partial<PatientProfile> & {
  examCount?:             number;   // profile.exams.length
  firstExamPrescId?:      string;   // profile.exams[0]?.prescriptionId
  hasImage?:              boolean;  // profile.imageUrl !== ""
  hasNotes?:              boolean;  // profile.notes.length > 0
  fileCount?:             number;   // profile.attachedFiles.length
  firstFileDownloadPath?: string;   // profile.attachedFiles[0]?.downloadPath
  downloadAllFiles?:      boolean;  // attempt actual download of every attachedFile → assert all succeed
  downloadImage?:         boolean;  // attempt actual download of imageUrl → assert success
};

export const EXPECTED: Record<string, ExpectedPatient> = {

  /**
   * BN260225002 — Default smoke-test patient.
   *
   * Exercises edge-case fields:
   *   - Name contains special punctuation ()!@  → flagged as quality issue, NOT stripped
   *   - Phone includes country code +84 prefix
   *   - Address is a long free-text field
   *   - No patient photo (hasImage = false)
   *   - 1 exam visit
   *   - 4 attached files (File liên quan) with PDF download URLs
   *   - Has a multi-line notes section (rich HTML — extraction best-effort)
   *
   * Raw data from BN260225002.html (2026-03-25):
   *   Mã số: BN260225002
   *   Họ tên: Test tên ()!@
   *   Tuổi/Năm sinh: 1923 (103T)
   *   Giới tính: Nam
   *   Điện thoại: +84 0900000000
   *   Địa chỉ: Địa chỉ toàn ghi lung tung- có thể ghi cả số ĐT hoặc notes
   *   Nghề nghiệp: Job unkown
   *   Exams: 25/02/2026 | DT260225004 | test | (empty) | (empty)
   *   Files: 4 PDFs via /Pages/Download.aspx?f=<token>&open=1
   *   Ghi chú: rich HTML ("ádsa", "Ghi chus ghi chú") — notes optional/best-effort
   *
   * File download tokens (from BN260225002.html data-v attributes):
   *   File 1 "Test tên ()!@ - file 1":
   *     /Pages/Download.aspx?f=QObL6BeQ5AhGq62BJn19grVDe05XcepcXA%2b9yCHrWzFeU%2blN6vjRd4uHVjwkOpIl&open=1
   *   File 2 "Test tên ()!@ - file 1 - file 2":
   *     /Pages/Download.aspx?f=QObL6BeQ5AhGq62BJn19grVDe05XcepcheSkNrdzh1%2bA5n1B7LnviLVWN%2fPHLnCE&open=1
   *   File 3 "Test tên ()!@ - file 2":
   *     /Pages/Download.aspx?f=QObL6BeQ5AhGq62BJn19grVDe05XcepciFCm5iRf9BaAbTTDvImlQFs9f0zwNXq0&open=1
   *   File 4 "Test tên ()!@ - file 1" (duplicate name):
   *     /Pages/Download.aspx?f=QObL6BeQ5AhGq62BJn19grVDe05Xcepc08RaqkOy%2fa3Gm4kN9B2oWIJiqGGXk46D&open=1
   */
  BN260225002: {
    name:             "Test tên ()!@",
    ageBirth:         "1923 (103T)",
    gender:           "Nam",
    phone:            "+84 0900000000",
    address:          "Địa chỉ toàn ghi lung tung- có thể ghi cả số ĐT hoặc notes",
    job:              "Job unkown",
    hasImage:         true,
    hasNotes:         true,   // best-effort — may be false if rich HTML extraction fails
    examCount:        1,
    firstExamPrescId: "DT260225004",
    fileCount:        4,
    firstFileDownloadPath: "/Pages/Download.aspx?f=QObL6BeQ5AhGq62BJn19grVDe05XcepcXA%2b9yCHrWzFeU%2blN6vjRd4uHVjwkOpIl&open=1",
    downloadAllFiles: true,
    downloadImage:     true,
  },

  /**
   * BN990000005 — Reference patient with image + 11 exam history.
   * Used to verify baseline scraping still works after changes.
   */
  BN990000005: {
    name:             "Nguyễn Văn An",
    phone:            "0900000000",
    address:          "LONG AN",
    gender:           "Nữ",
    ageBirth:         "1996 (30T)",
    job:              "",
    hasImage:         true,
    hasNotes:         false,
    examCount:        11,
    firstExamPrescId: "DT990000002",
    fileCount:        0,
    downloadAllFiles: false,  // fileCount: 0 — no files present → assert false (skip download)
    downloadImage:     true,
  },

};
