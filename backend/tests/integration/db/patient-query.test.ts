/**
 * patient-query.test.ts — Integration test for getClientFullRecord.
 *
 * Migrated from src/shared/db/__tests__/run-patient-query-test.ts.
 */

import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { seedTestData, cleanTestData, closePool } from "../../setup/helpers";
import { getClientFullRecord } from "../../../src/shared/db/query-patients";
import {
  CLIENT_ID_P01, CLIENT_ID_P03, CLIENT_ID_P05,
  EXPECTED_P01, EXPECTED_P03, EXPECTED_P05,
} from "./patient-query.expected";

describe("getClientFullRecord", () => {
  beforeAll(async () => {
    await cleanTestData();
    await seedTestData();
  });

  afterAll(async () => {
    await cleanTestData();
    await closePool();
  });

  describe("P01 — full record with prescriptions", () => {
    test("client fields match", async () => {
      const r01 = await getClientFullRecord(CLIENT_ID_P01);
      for (const [key, val] of Object.entries(EXPECTED_P01.client)) {
        expect((r01.client as Record<string, unknown>)[key]).toBe(val);
      }
    });

    test("latestPrescriptionCode", async () => {
      const r01 = await getClientFullRecord(CLIENT_ID_P01);
      expect(r01.latestPrescription?.prescription_code).toBe(EXPECTED_P01.latestPrescriptionCode);
    });

    test("medicineCount", async () => {
      const r01 = await getClientFullRecord(CLIENT_ID_P01);
      expect(r01.medicines.length).toBe(EXPECTED_P01.medicineCount);
    });

    test("examCount", async () => {
      const r01 = await getClientFullRecord(CLIENT_ID_P01);
      expect(r01.examHistory.length).toBe(EXPECTED_P01.examCount);
    });
  });

  describe("P03 — no phone patient", () => {
    test("client fields match", async () => {
      const r03 = await getClientFullRecord(CLIENT_ID_P03);
      for (const [key, val] of Object.entries(EXPECTED_P03.client)) {
        expect((r03.client as Record<string, unknown>)[key]).toBe(val);
      }
    });

    test("latestPrescriptionCode", async () => {
      const r03 = await getClientFullRecord(CLIENT_ID_P03);
      expect(r03.latestPrescription?.prescription_code).toBe(EXPECTED_P03.latestPrescriptionCode);
    });
  });

  describe("P05 — no prescriptions", () => {
    test("client fields match", async () => {
      const r05 = await getClientFullRecord(CLIENT_ID_P05);
      for (const [key, val] of Object.entries(EXPECTED_P05.client)) {
        expect((r05.client as Record<string, unknown>)[key]).toBe(val);
      }
    });

    test("latestPrescription is null", async () => {
      const r05 = await getClientFullRecord(CLIENT_ID_P05);
      expect(r05.latestPrescription).toBeNull();
    });

    test("examHistory is empty", async () => {
      const r05 = await getClientFullRecord(CLIENT_ID_P05);
      expect(r05.examHistory.length).toBe(EXPECTED_P05.examCount);
    });
  });
});
