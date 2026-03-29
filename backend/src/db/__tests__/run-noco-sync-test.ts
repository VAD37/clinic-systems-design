/**
 * run-noco-sync-test.ts — Console-only unit tests for noco-sync helpers.
 */

import { findBaseByTitle } from "../noco-sync";

let passed = 0;
let failed = 0;

function assert(label: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`  ✓ ${label}`);
    passed++;
    return;
  }

  console.error(`  ✗ ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  failed++;
}

console.log("\nfindBaseByTitle");
const bases = [
  { id: "base-1", title: "Main", sources: [] },
  { id: "base-2", title: "Archive", sources: [] },
];
assert("returns matching base", findBaseByTitle(bases, "Main")?.id, "base-1");
assert("matches title case-insensitively", findBaseByTitle(bases, "main")?.id, "base-1");
assert("returns null when base is missing", findBaseByTitle(bases, "Missing"), null);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
