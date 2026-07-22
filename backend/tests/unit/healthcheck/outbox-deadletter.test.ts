import { describe, it, expect } from "vitest";
import { classifyOutboxDeadLetter } from "../../../src/services/healthcheck/report";

describe("classifyOutboxDeadLetter", () => {
  it("ok when no dead rows", () => expect(classifyOutboxDeadLetter(0, 1).severity).toBe("ok"));
  it("down when dead rows reach the threshold", () => {
    const c = classifyOutboxDeadLetter(3, 1);
    expect(c.severity).toBe("down");
    expect(c.name).toBe("outbox-deadletter");
  });
});
