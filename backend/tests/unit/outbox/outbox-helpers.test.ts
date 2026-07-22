import { describe, it, expect } from "vitest";
import { buildDedupKey, parseOutboxPayload } from "../../../src/shared/db/outbox";

describe("buildDedupKey", () => {
  it("is type:id:stage — stable, never a timestamp", () => {
    expect(buildDedupKey("workflow_event", "DT260225004", "prescription_delivery"))
      .toBe("workflow_event:DT260225004:prescription_delivery");
  });
});

describe("parseOutboxPayload", () => {
  it("accepts a well-formed template payload", () => {
    const p = parseOutboxPayload({
      kind: "template",
      recipient: { phone: "0900000000", zaloId: null },
      templateId: "563442",
      params: { customer_name: "A", id: "DT1", doctor_name: "BS", next_date: "01/03/2026" },
    });
    expect(p?.kind).toBe("template");
  });
  it("returns null on unknown kind (no throw, no `as`)", () => {
    expect(parseOutboxPayload({ kind: "carrier-pigeon" })).toBeNull();
  });
  it("returns null when template params contain a non-string value", () => {
    expect(parseOutboxPayload({
      kind: "template", recipient: { phone: "x", zaloId: null },
      templateId: "1", params: { next_date: 42 },
    })).toBeNull();
  });
});
