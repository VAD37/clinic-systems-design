/**
 * F1 — phone_normalized must NOT be wiped when a subsequent upsert returns null.
 *
 * Vietmis pages occasionally return phone strings that fail strict E.164
 * normalization (foreign numbers, comma-separated multi-phones, garbled scrapes,
 * temporary nurse edits). Today the upsert SQL has no COALESCE guard on
 * phone_normalized, so any null write overwrites the previous good value, and
 * the patient is permanently silenced from Zalo notifications because the
 * downstream COALESCE(c.phone, vp.phone) in getPendingEvents has nothing left
 * to fall back to.
 *
 * Run: npx vitest run --project=integration tests/integration/db-sync/phone-coalesce-db.test.ts
 */

import { describe, test, expect, beforeEach, afterAll } from "vitest";
import { query, closePool } from "../../setup/helpers";
import {
  upsertClientFromProfile,
  upsertVietmisPatient,
} from "../../../src/services/db-sync/upsert-patients";
import type { CrawlerPatientProfile } from "../../../src/shared/schema";

const PATIENT_CODE = "BN991005001";

const GOOD_PROFILE: CrawlerPatientProfile = {
  patientCode:     PATIENT_CODE,
  name:            "F1 Test Patient",
  ageBirthRaw:     "1990 (35T)",
  genderRaw:       "Nam",
  phoneRaw:        "0900000000",
  phoneNormalized: "+84900000000",
  address:         "123 Test St",
  job:             "Engineer",
  notes:           "",
  imageUrl:        "",
  attachedFiles:   [],
  exams:           [],
  qualityIssues:   [],
  createdDateRaw:  "01/01/2026",
  lastExamDateRaw: "15/03/2026",
};

async function cleanup(): Promise<void> {
  const vp = await query<{ client_id: string | null }>(
    "SELECT client_id FROM vietmis_patients WHERE patient_code = $1",
    [PATIENT_CODE],
  );
  const cid = vp.rows[0]?.client_id ?? null;
  await query("DELETE FROM vietmis_patients WHERE patient_code = $1", [PATIENT_CODE]);
  if (cid) await query("DELETE FROM clients WHERE id = $1", [cid]);
  await query("DELETE FROM clients WHERE patient_code = $1", [PATIENT_CODE]);
}

afterAll(async () => {
  await cleanup();
  await closePool();
});

describe("phone_normalized COALESCE guard (F1)", () => {
  beforeEach(async () => {
    await cleanup();
  });

  test("clients: previous valid phone is preserved when re-upserting with null phone", async () => {
    const clientId = await upsertClientFromProfile(GOOD_PROFILE);

    const before = await query<{ phone_normalized: string | null }>(
      "SELECT phone_normalized FROM clients WHERE id = $1",
      [clientId],
    );
    expect(before.rows[0]?.phone_normalized).toBe("+84900000000");

    // Simulate a refresh where the scraper returned a phone normalizePhone
    // couldn't handle (foreign / garbled) — phoneNormalized comes back as null.
    const nullPhoneProfile: CrawlerPatientProfile = {
      ...GOOD_PROFILE,
      phoneRaw:        "abc123",
      phoneNormalized: null,
    };
    await upsertClientFromProfile(nullPhoneProfile);

    const after = await query<{ phone_normalized: string | null }>(
      "SELECT phone_normalized FROM clients WHERE id = $1",
      [clientId],
    );
    expect(after.rows[0]?.phone_normalized).toBe("+84900000000");
  });

  test("vietmis_patients: previous valid phone is preserved when re-upserting with null phone", async () => {
    const clientId = await upsertClientFromProfile(GOOD_PROFILE);
    await upsertVietmisPatient(GOOD_PROFILE, clientId);

    const before = await query<{ phone_normalized: string | null }>(
      "SELECT phone_normalized FROM vietmis_patients WHERE patient_code = $1",
      [PATIENT_CODE],
    );
    expect(before.rows[0]?.phone_normalized).toBe("+84900000000");

    const nullPhoneProfile: CrawlerPatientProfile = {
      ...GOOD_PROFILE,
      phoneRaw:        "abc123",
      phoneNormalized: null,
    };
    await upsertVietmisPatient(nullPhoneProfile, clientId);

    const after = await query<{ phone_normalized: string | null }>(
      "SELECT phone_normalized FROM vietmis_patients WHERE patient_code = $1",
      [PATIENT_CODE],
    );
    expect(after.rows[0]?.phone_normalized).toBe("+84900000000");
  });

  test("clients: empty-string phone is also treated as 'no value' (does not wipe)", async () => {
    const clientId = await upsertClientFromProfile(GOOD_PROFILE);

    const emptyPhoneProfile: CrawlerPatientProfile = {
      ...GOOD_PROFILE,
      phoneRaw:        "",
      phoneNormalized: "" as unknown as string | null,
    };
    await upsertClientFromProfile(emptyPhoneProfile);

    const after = await query<{ phone_normalized: string | null }>(
      "SELECT phone_normalized FROM clients WHERE id = $1",
      [clientId],
    );
    expect(after.rows[0]?.phone_normalized).toBe("+84900000000");
  });

  test("clients: a NEW valid phone DOES overwrite the old one (forward update still works)", async () => {
    const clientId = await upsertClientFromProfile(GOOD_PROFILE);

    const newPhoneProfile: CrawlerPatientProfile = {
      ...GOOD_PROFILE,
      phoneRaw:        "0987654321",
      phoneNormalized: "+84987654321",
    };
    await upsertClientFromProfile(newPhoneProfile);

    const after = await query<{ phone_normalized: string | null }>(
      "SELECT phone_normalized FROM clients WHERE id = $1",
      [clientId],
    );
    expect(after.rows[0]?.phone_normalized).toBe("+84987654321");
  });

  test("clients: insert-with-null phone still works on first write (no existing value to preserve)", async () => {
    const nullPhoneProfile: CrawlerPatientProfile = {
      ...GOOD_PROFILE,
      phoneRaw:        "",
      phoneNormalized: null,
    };
    const clientId = await upsertClientFromProfile(nullPhoneProfile);

    const after = await query<{ phone_normalized: string | null }>(
      "SELECT phone_normalized FROM clients WHERE id = $1",
      [clientId],
    );
    expect(after.rows[0]?.phone_normalized).toBeNull();
  });

  test("vietmis_patients: a NEW valid phone DOES overwrite the old one", async () => {
    const clientId = await upsertClientFromProfile(GOOD_PROFILE);
    await upsertVietmisPatient(GOOD_PROFILE, clientId);

    const newPhoneProfile: CrawlerPatientProfile = {
      ...GOOD_PROFILE,
      phoneRaw:        "0987654321",
      phoneNormalized: "+84987654321",
    };
    await upsertVietmisPatient(newPhoneProfile, clientId);

    const after = await query<{ phone_normalized: string | null }>(
      "SELECT phone_normalized FROM vietmis_patients WHERE patient_code = $1",
      [PATIENT_CODE],
    );
    expect(after.rows[0]?.phone_normalized).toBe("+84987654321");
  });
});
