/**
 * Unit test for the pure tag-derivation of the tags-rebuild job (F5, step 1).
 *
 * `deriveTags` maps the newest prescription cycle's events → the derived `clients.tags`
 * cache. It MUST be pure, deterministic, sorted + deduped, and independent of the input
 * array order (a rebuildable cache means running it twice on the same logical state yields
 * byte-identical output). No clock, no DB.
 *
 * Run: npx vitest run --project=unit tests/unit/delivery/derive-tags.test.ts
 */

import { describe, it, expect } from "vitest";
import { deriveTags } from "../../../src/services/delivery/tags-rebuild";

describe("deriveTags (F5 tag vocabulary)", () => {
  it("active cycle with a done delivery", () => {
    expect(
      deriveTags([
        { eventType: "prescription_delivery", status: "done" },
        { eventType: "return_reminder", status: "pending" },
      ]),
    ).toEqual(["cycle:active", "stage:prescription_delivery"]);
  });

  it("completed cycle", () => {
    expect(deriveTags([{ eventType: "post_checkup", status: "done" }])).toEqual([
      "cycle:complete",
      "stage:post_checkup",
    ]);
  });

  it("failed send is flagged", () => {
    expect(
      deriveTags([{ eventType: "prescription_delivery", status: "failed" }]),
    ).toContain("send:failed");
  });

  it("muted when newest event is skipped", () => {
    expect(
      deriveTags([{ eventType: "prescription_delivery", status: "skipped" }]),
    ).toContain("muted");
  });

  it("muted + furthest done stage in a multi-event cycle (structural recency, not temporal)", () => {
    // delivery done, then return_reminder skipped: the furthest-stage event (return_reminder)
    // is skipped -> muted; the furthest DONE stage is prescription_delivery. No pending/running
    // event -> NOT cycle:active. Order-independent.
    expect(
      deriveTags([
        { eventType: "prescription_delivery", status: "done" },
        { eventType: "return_reminder", status: "skipped" },
      ]),
    ).toEqual(["muted", "stage:prescription_delivery"]);
    // same multiset, reversed input order -> identical output (determinism)
    expect(
      deriveTags([
        { eventType: "return_reminder", status: "skipped" },
        { eventType: "prescription_delivery", status: "done" },
      ]),
    ).toEqual(["muted", "stage:prescription_delivery"]);
  });

  it("empty cycle → no tags", () => {
    expect(deriveTags([])).toEqual([]);
  });

  // Determinism: same logical state, permuted input → byte-identical output.
  it("is independent of input order (sorted + deduped)", () => {
    const a = deriveTags([
      { eventType: "prescription_delivery", status: "done" },
      { eventType: "return_reminder", status: "pending" },
    ]);
    const b = deriveTags([
      { eventType: "return_reminder", status: "pending" },
      { eventType: "prescription_delivery", status: "done" },
    ]);
    expect(b).toEqual(a);
    // Output is sorted ascending.
    expect([...a].sort()).toEqual(a);
  });
});
