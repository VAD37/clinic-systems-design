/**
 * noco-sync.test.ts — Unit test for findBaseByTitle helper.
 *
 * Migrated from src/db/__tests__/run-noco-sync-test.ts.
 */

import { describe, test, expect } from "vitest";
import { findBaseByTitle } from "../../../src/db/noco-sync";

const bases = [
  { id: "base-1", title: "Main", sources: [] },
  { id: "base-2", title: "Archive", sources: [] },
];

describe("findBaseByTitle", () => {
  test("returns matching base", () => {
    expect(findBaseByTitle(bases, "Main")?.id).toBe("base-1");
  });

  test("matches title case-insensitively", () => {
    expect(findBaseByTitle(bases, "main")?.id).toBe("base-1");
  });

  test("returns null when base is missing", () => {
    expect(findBaseByTitle(bases, "Missing")).toBeNull();
  });
});
