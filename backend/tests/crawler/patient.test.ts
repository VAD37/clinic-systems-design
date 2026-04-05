/**
 * patient.test.ts — Integration test for patient-detail scraper.
 *
 * Scrapes patients listed in patient-detail.expected.ts and
 * validates each field against expected values.
 */

import { describe, test, expect, beforeAll, afterAll } from "vitest";
import path from "path";
import { getBrowserContext, closeBrowser } from "../../src/services/vietmis-crawler/browser";
import { getLoggedInPage } from "../../src/services/vietmis-crawler/auth";
import { scrapePatientProfile, sanitizeProfile, downloadAttachedFile, downloadImage } from "../../src/services/vietmis-crawler/patient-detail";
import { EXPECTED } from "./fixtures/patient-detail.expected";
import type { Page, BrowserContext } from "playwright";

const TEST_CACHE = path.resolve("exports/test-cache");

let page: Page;
let context: BrowserContext;

describe("patient scraper", () => {
  beforeAll(async () => {
    context = await getBrowserContext();
    page = await getLoggedInPage(context);
  }, 30_000);

  afterAll(async () => {
    await closeBrowser();
  });

  for (const id of Object.keys(EXPECTED)) {
    const exp = EXPECTED[id];

    test(`scrapes ${id} correctly`, async () => {
      const raw = await scrapePatientProfile(page, id);
      const profile = sanitizeProfile(raw);

      expect(profile.name).toBe(exp.name);
      expect(profile.phone).toBe(exp.phone);
      expect(profile.address).toBe(exp.address);
      expect(profile.gender).toBe(exp.gender);
      expect(profile.ageBirth).toBe(exp.ageBirth);
      expect(profile.job).toBe(exp.job ?? "");
      expect(profile.imageUrl !== "").toBe(exp.hasImage);
      expect(profile.exams.length).toBe(exp.examCount);
      expect(profile.exams[0]?.prescriptionId ?? "").toBe(exp.firstExamPrescId);
      expect(profile.attachedFiles.length).toBe(exp.fileCount);
      expect(profile.attachedFiles[0]?.downloadPath ?? "").toBe(exp.firstFileDownloadPath ?? "");

      if (exp.hasNotes !== undefined) {
        expect(profile.notes.length > 0).toBe(exp.hasNotes);
      }
    }, 60_000);
  }
});
