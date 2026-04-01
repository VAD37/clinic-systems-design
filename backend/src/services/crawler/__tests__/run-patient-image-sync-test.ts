/**
 * run-patient-image-sync-test.ts — Unit tests for patient image upload decision.
 *
 * Zero dependencies: no DB, no browser, no env file.
 * Run: npm run test:patient:image-sync
 */

import {
  hasProfilePhotoAttachment,
  shouldUploadPatientImage,
  type StoredPatientImageState,
} from "../patient-image-sync";

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`  PASS ✓  ${label}`);
    passed++;
  } else {
    console.log(`  FAIL ✗  ${label}`);
    console.log(`          expected: ${JSON.stringify(expected)}`);
    console.log(`          actual:   ${JSON.stringify(actual)}`);
    failed++;
  }
}

const base: StoredPatientImageState = {
  image_url_vietmis: "https://clinic.vietmis.vn/images/patient.jpg",
  image_minio_key: "patients/BN260101001/abc.jpg",
  profile_photo: '[{"url":"https://pkobj.vad37.com/clinic/patient.jpg"}]',
};

console.log("\nhasProfilePhotoAttachment");
check("null is missing", hasProfilePhotoAttachment(null), false);
check("empty string is missing", hasProfilePhotoAttachment(""), false);
check("empty array string is missing", hasProfilePhotoAttachment("[]"), false);
check("json array with item is present", hasProfilePhotoAttachment('[{"x":1}]'), true);
check("legacy non-json string counts as present", hasProfilePhotoAttachment("legacy-value"), true);

console.log("\nshouldUploadPatientImage");
check("no stored row uploads", shouldUploadPatientImage(null, base.image_url_vietmis ?? ""), true);
check("missing minio key uploads", shouldUploadPatientImage({ ...base, image_minio_key: null }, base.image_url_vietmis ?? ""), true);
check("vietmis url changed uploads", shouldUploadPatientImage(base, "https://clinic.vietmis.vn/images/new.jpg"), true);
check("missing profile photo uploads", shouldUploadPatientImage({ ...base, profile_photo: "[]" }, base.image_url_vietmis ?? ""), true);
check("fully in-sync skips upload", shouldUploadPatientImage(base, base.image_url_vietmis ?? ""), false);

if (failed > 0) {
  console.error(`\nFAIL: ${failed} patient image sync test(s) failed`);
  process.exit(1);
}

console.log(`\nPASS: ${passed} patient image sync test(s) passed`);
