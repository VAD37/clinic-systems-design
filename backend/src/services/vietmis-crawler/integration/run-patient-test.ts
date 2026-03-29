/**
 * run-patient-test.ts — Integration test for patient-detail scraper.
 *
 * Runs the scraper on patients listed in patient-detail.expected.ts and
 * validates each field against expected values. Logs PASS/FAIL per field.
 *
 * Expected values are TypeScript constants (not JSON) — renaming a PatientProfile
 * field causes a compile error here, catching drift early.
 *
 * CLI:
 *   npx ts-node src/services/crawler/integration/run-patient-test.ts
 *   npx ts-node src/services/crawler/integration/run-patient-test.ts --id=BN260225002
 *   npx ts-node src/services/crawler/integration/run-patient-test.ts --id=BN260225002,BN990000005
 */

import path from "path";
import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage } from "../auth";
import { scrapePatientProfile, sanitizeProfile, printProfile, downloadAttachedFile, downloadImage } from "../patient-detail";
import { EXPECTED } from "./patient-detail.expected";

const TEST_CACHE = path.resolve("exports/test-cache");

// ── Assertion helper ───────────────────────────────────────────────────────────

function check(
  label: string,
  actual: string | number | boolean,
  expected: string | number | boolean | undefined,
): boolean {
  if (expected === undefined) return true;
  const pass = String(actual).trim() === String(expected).trim();
  const icon = pass ? "✓" : "✗";
  const detail = pass ? "" : `  expected: "${expected}"  got: "${actual}"`;
  console.log(`  ${icon} ${label}${detail}`);
  return pass;
}

function warnCheck(
  label: string,
  actual: string | number | boolean,
  expected: string | number | boolean | undefined,
): void {
  if (expected === undefined) return;
  const pass = String(actual).trim() === String(expected).trim();
  if (!pass) {
    console.warn(`  ⚠ ${label}  expected: "${expected}"  got: "${actual}" (warning only)`);
  } else {
    console.log(`  ✓ ${label}`);
  }
}

// ── Test runner ────────────────────────────────────────────────────────────────

async function runTests(filterIds?: string[]): Promise<void> {
  const ids = filterIds?.length ? filterIds : Object.keys(EXPECTED);

  if (ids.length === 0) {
    console.error("No patient IDs to test. Add entries to patient-detail.expected.ts");
    process.exit(1);
  }

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  let passed = 0;
  let failed = 0;

  for (const id of ids) {
    const exp = EXPECTED[id];
    if (!exp) {
      console.warn(`\n[SKIP] ${id} — no expected data in patient-detail.expected.ts`);
      continue;
    }

    console.log(`\n[TEST] ${id}`);

    let profile;
    try {
      const raw = await scrapePatientProfile(page, id);
      profile = sanitizeProfile(raw);
    } catch (err) {
      console.error(`  ✗ scrape failed: ${err instanceof Error ? err.message : String(err)}`);
      failed++;
      continue;
    }

    // Print full debug output
    printProfile(profile);

    // ── Field assertions ──────────────────────────────────────────────────────
    const results: boolean[] = [];

    results.push(check("name",            profile.name,                        exp.name));
    results.push(check("phone",           profile.phone,                       exp.phone));
    results.push(check("address",         profile.address,                     exp.address));
    results.push(check("gender",          profile.gender,                      exp.gender));
    results.push(check("ageBirth",        profile.ageBirth,                    exp.ageBirth));
    results.push(check("job",             profile.job,                         exp.job ?? ""));
    results.push(check("hasImage",        profile.imageUrl !== "",             exp.hasImage));
    results.push(check("examCount",       profile.exams.length,                exp.examCount));
    results.push(check("firstExamPrescId",
      profile.exams[0]?.prescriptionId ?? "",
      exp.firstExamPrescId,
    ));
    results.push(check("fileCount",       profile.attachedFiles.length,        exp.fileCount));
    results.push(check("firstFileDownloadPath",
      profile.attachedFiles[0]?.downloadPath ?? "",
      exp.firstFileDownloadPath,
    ));

    // hasNotes: only check non-empty, never assert exact content (rich HTML can change)
    if (exp.hasNotes !== undefined) {
      results.push(check("hasNotes", profile.notes.length > 0, exp.hasNotes));
    }

    // qualityIssues: warn but don't fail — faulty data is expected for edge-case patients
    warnCheck("qualityIssues=0", profile.qualityIssues.length, 0);

    // downloadAllFiles: attempt actual HTTP download of every attached file
    if (exp.downloadAllFiles !== undefined) {
      if (profile.attachedFiles.length === 0) {
        results.push(check("downloadAllFiles", false, exp.downloadAllFiles));
      } else {
        let allSaved = true;
        for (const [i, f] of profile.attachedFiles.entries()) {
          const saved = await downloadAttachedFile(context, f, id, i, TEST_CACHE);
          const ok = saved !== "";
          console.log(`  ${ok ? "✓" : "✗"} downloadFile[${i + 1}/${profile.attachedFiles.length}] ${ok ? saved : "FAILED — " + f.title}`);
          if (ok) console.log(`    → exports/test-cache/files/${id}/${saved}`);
          if (!ok) allSaved = false;
        }
        results.push(check("downloadAllFiles", allSaved, exp.downloadAllFiles));
      }
    }

    // downloadImage: attempt actual HTTP download of patient image
    if (exp.downloadImage !== undefined) {
      const saved = await downloadImage(context, profile.imageUrl, id, TEST_CACHE);
      results.push(check("downloadImage", saved !== "", exp.downloadImage));
      if (saved) console.log(`    → exports/test-cache/images/${saved}`);
    }

    const allPass = results.every(Boolean);
    if (allPass) { passed++; console.log("  → PASS"); }
    else         { failed++; console.log("  → FAIL"); }
  }

  console.log(`\n${"─".repeat(40)}`);
  console.log(`Results: ${passed} passed, ${failed} failed / ${ids.length} total`);
  console.log("─".repeat(40));

  await closeBrowser();
  if (failed > 0) process.exit(1);
}

// ── Entry point ────────────────────────────────────────────────────────────────

const argIds = process.argv
  .find((a) => a.startsWith("--id="))
  ?.split("=")[1]
  ?.split(",")
  .map((s) => s.trim())
  .filter(Boolean);

runTests(argIds ?? []).catch((err) => {
  console.error("Test runner error:", err);
  process.exit(1);
});
