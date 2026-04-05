/**
 * clients-clinical-view.test.ts — Integration test for v_clients_clinical.
 *
 * Migrated from src/db/__tests__/run-clients-clinical-view-test.ts.
 */

import { describe, test, expect, beforeAll, afterAll } from "vitest";
import {
  seedTestData as insertSeedData,
  cleanTestData as truncateSeedData,
  query,
  closePool,
} from "../../setup/helpers";

type ClinicalViewRow = {
  uuid: string;
  vietmis_patient_code: string | null;
  vietmis_patient_ref: string | null;
  phone_normalized: string | null;
  patient_display: string;
  tags: string[];
  agent_notes: string | null;
  profile_photo: string | null;
  latest_prescription_code: string | null;
  last_examination_result: string | null;
  latest_medicines_text: string | null;
  visited_last_30_days: boolean;
  visited_last_90_days: boolean;
  visited_last_year: boolean;
  last_examination_at_iso: string | null;
  proposed_re_examination_at_iso: string | null;
  client_created_at_iso: string;
  client_updated_at_iso: string;
};

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

async function getRowByPatientCode(patientCode: string): Promise<ClinicalViewRow | null> {
  const res = await query<ClinicalViewRow>(
    `SELECT * FROM v_clients_clinical WHERE vietmis_patient_code = $1`,
    [patientCode],
  );
  return res.rows[0] ?? null;
}

describe("v_clients_clinical view", () => {
  beforeAll(async () => {
    await truncateSeedData();
    await insertSeedData();
  });

  afterAll(async () => {
    await truncateSeedData();
    await closePool();
  });

  describe("P01 — latest exam + medicine summary", () => {
    let p01: ClinicalViewRow | null;

    beforeAll(async () => {
      p01 = await getRowByPatientCode("BN990101001");
    });

    test("row exists", () => {
      expect(p01).not.toBeNull();
    });

    test("latest prescription code", () => {
      expect(p01!.latest_prescription_code).toBe("DT990101002");
    });

    test("latest diagnosis", () => {
      expect(p01!.last_examination_result).toBe(
        "Gãy lại xương đùi P/ KHX 2 năm mổ 06/09/2025",
      );
    });

    test("patient ref", () => {
      expect(p01!.vietmis_patient_ref).toBe("/patient/BN990101001");
    });

    test("phone", () => {
      expect(p01!.phone_normalized).toBe("+84900000000");
    });

    test("agent notes is null", () => {
      expect(p01!.agent_notes).toBeNull();
    });

    test("profile photo is null", () => {
      expect(p01!.profile_photo).toBeNull();
    });

    test("patient display has name, age, gender", () => {
      const expectedAge = new Date().getUTCFullYear() - 1949;
      expect(p01!.patient_display).toBe(`Nguyễn Văn An (${expectedAge}, female)`);
    });

    test("medicine line count is 6", () => {
      const meds = p01!.latest_medicines_text ?? "";
      const lines = meds === "" ? [] : meds.split("\n");
      expect(lines.length).toBe(6);
    });

    test("first medicine line starts with Mobic 7.5mg", () => {
      const lines = (p01!.latest_medicines_text ?? "").split("\n");
      expect(lines[0]).toMatch(/^Mobic 7\.5mg/);
    });

    test("second medicine line starts with Zanicidol", () => {
      const lines = (p01!.latest_medicines_text ?? "").split("\n");
      expect(lines[1]).toMatch(/^Zanicidol/);
    });

    test("last medicine line starts with Regabin", () => {
      const lines = (p01!.latest_medicines_text ?? "").split("\n");
      expect(lines[5]).toMatch(/^Regabin/);
    });

    test("visited_last_30_days is true", () => {
      expect(p01!.visited_last_30_days).toBe(true);
    });

    test("visited_last_90_days is true", () => {
      expect(p01!.visited_last_90_days).toBe(true);
    });

    test("visited_last_year is true", () => {
      expect(p01!.visited_last_year).toBe(true);
    });

    test("last_examination_at_iso is ISO UTC", () => {
      expect(p01!.last_examination_at_iso).toMatch(ISO_UTC_RE);
    });

    test("proposed_re_examination_at_iso is ISO UTC", () => {
      expect(p01!.proposed_re_examination_at_iso).toMatch(ISO_UTC_RE);
    });

    test("client_created_at_iso is ISO UTC", () => {
      expect(p01!.client_created_at_iso).toMatch(ISO_UTC_RE);
    });

    test("client_updated_at_iso is ISO UTC", () => {
      expect(p01!.client_updated_at_iso).toMatch(ISO_UTC_RE);
    });
  });

  describe("P05 — no prescriptions edge case", () => {
    let p05: ClinicalViewRow | null;

    beforeAll(async () => {
      p05 = await getRowByPatientCode("BN990101005");
    });

    test("row exists", () => {
      expect(p05).not.toBeNull();
    });

    test("latest prescription is null", () => {
      expect(p05!.latest_prescription_code).toBeNull();
    });

    test("latest diagnosis is null", () => {
      expect(p05!.last_examination_result).toBeNull();
    });

    test("medicines summary is null", () => {
      expect(p05!.latest_medicines_text).toBeNull();
    });

    test("visited_last_30_days is false", () => {
      expect(p05!.visited_last_30_days).toBe(false);
    });

    test("visited_last_90_days is false", () => {
      expect(p05!.visited_last_90_days).toBe(false);
    });

    test("visited_last_year is false", () => {
      expect(p05!.visited_last_year).toBe(false);
    });

    test("last exam date is null", () => {
      expect(p05!.last_examination_at_iso).toBeNull();
    });

    test("proposed re-exam date is null", () => {
      expect(p05!.proposed_re_examination_at_iso).toBeNull();
    });

    test("patient ref", () => {
      expect(p05!.vietmis_patient_ref).toBe("/patient/BN990101005");
    });

    test("patient display has name, age, gender", () => {
      const expectedAge = new Date().getUTCFullYear() - 1942;
      expect(p05!.patient_display).toBe(`Nguyễn Văn An (${expectedAge}, female)`);
    });
  });
});
