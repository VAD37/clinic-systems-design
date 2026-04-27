import { describe, test, expect } from "vitest";
import {
  hasProfilePhotoAttachment,
  shouldUploadPatientImage,
  type StoredPatientImageState,
} from "../../../src/services/crawler/patient-image-sync";

const base: StoredPatientImageState = {
  image_url_vietmis: "https://clinic.vietmis.vn/images/patient.jpg",
  image_minio_key: "patients/BN260101001/abc.jpg",
  profile_photo: '[{"url":"https://pkobj.bsxuanctch.com/clinic/patient.jpg"}]',
};

describe("hasProfilePhotoAttachment", () => {
  test("null is missing", () => expect(hasProfilePhotoAttachment(null)).toBe(false));
  test("empty string is missing", () => expect(hasProfilePhotoAttachment("")).toBe(false));
  test("empty array string is missing", () => expect(hasProfilePhotoAttachment("[]")).toBe(false));
  test("json array with item is present", () => expect(hasProfilePhotoAttachment('[{"x":1}]')).toBe(true));
  test("legacy non-json string counts as present", () => expect(hasProfilePhotoAttachment("legacy-value")).toBe(true));
});

describe("shouldUploadPatientImage", () => {
  test("no stored row uploads", () => expect(shouldUploadPatientImage(null, base.image_url_vietmis ?? "")).toBe(true));
  test("missing minio key uploads", () => expect(shouldUploadPatientImage({ ...base, image_minio_key: null }, base.image_url_vietmis ?? "")).toBe(true));
  test("vietmis url changed uploads", () => expect(shouldUploadPatientImage(base, "https://clinic.vietmis.vn/images/new.jpg")).toBe(true));
  test("missing profile photo uploads", () => expect(shouldUploadPatientImage({ ...base, profile_photo: "[]" }, base.image_url_vietmis ?? "")).toBe(true));
  test("fully in-sync skips upload", () => expect(shouldUploadPatientImage(base, base.image_url_vietmis ?? "")).toBe(false));
});
