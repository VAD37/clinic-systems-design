/**
 * F3 — unit test for the pure outbox-envelope builder.
 *
 * buildTemplatePayload maps a workflow/booking template name to its registered id
 * and coerces every param value to a string, with no DB and no services import.
 *
 * Run: npx vitest run --project=unit tests/unit/workflows/envelope.test.ts
 */

import { describe, it, expect } from "vitest";
import { buildTemplatePayload } from "../../../src/shared/zalo/outbox-envelope";

describe("buildTemplatePayload", () => {
  it("maps examConfirm params to a template payload with the registered id", () => {
    const p = buildTemplatePayload(
      { phone: "0900000000", zaloId: null },
      "examConfirm",
      { customer_name: "A", id: "DT1", doctor_name: "BS", next_date: "01/03/2026" },
    );
    expect(p.kind).toBe("template");
    expect(p.templateId).toBe("611469");
    expect(p.params.next_date).toBe("01/03/2026");
  });

  it("coerces every param value to a string (ZBS params are strings)", () => {
    const p = buildTemplatePayload({ phone: "x", zaloId: null }, "examConfirm", { id: "DT1" });
    expect(typeof p.params.id).toBe("string");
  });

  it("carries the recipient through unchanged", () => {
    const p = buildTemplatePayload(
      { phone: null, zaloId: "uid-9" },
      "postCheckup",
      { customer_name: "B" },
    );
    expect(p.templateId).toBe("611468");
    expect(p.recipient).toEqual({ phone: null, zaloId: "uid-9" });
  });
});
