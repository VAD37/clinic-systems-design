import { describe, test, expect } from "vitest";

import { parseZaloAdmins } from "../../../src/shared/config";

const OA = "1341741548753187671";
const valid = (over: Record<string, unknown> = {}): string =>
  JSON.stringify([
    { name: "Clinic Admin", uid: "0000000000000000001", oaId: OA, receivesNotifications: true, ...over },
  ]);

describe("parseZaloAdmins", () => {
  // ── Empty / absent → empty allowlist (a valid state, never throws) ──────────
  test("undefined → []", () => expect(parseZaloAdmins(undefined)).toEqual([]));
  test("empty string → []", () => expect(parseZaloAdmins("")).toEqual([]));
  test("whitespace-only → []", () => expect(parseZaloAdmins("   ")).toEqual([]));
  test('empty JSON array "[]" → []', () => expect(parseZaloAdmins("[]")).toEqual([]));

  // ── Malformed input degrades to [] rather than crashing boot ────────────────
  test("malformed JSON → []", () => expect(parseZaloAdmins("{not json")).toEqual([]));
  test("non-array JSON → []", () => {
    expect(parseZaloAdmins('{"uid":"0000000000000000001"}')).toEqual([]);
    expect(parseZaloAdmins('"a string"')).toEqual([]);
    expect(parseZaloAdmins("42")).toEqual([]);
    expect(parseZaloAdmins("null")).toEqual([]);
  });

  // ── Valid entries ───────────────────────────────────────────────────────────
  test("single valid entry parses fully", () => {
    const r = parseZaloAdmins(valid());
    expect(r).toEqual([
      { name: "Clinic Admin", uid: "0000000000000000001", oaId: OA, receivesNotifications: true },
    ]);
  });

  test("multiple entries keep order and boolean value", () => {
    const raw = JSON.stringify([
      { name: "A", uid: "0000000000000000000", oaId: OA, receivesNotifications: false },
      { name: "B", uid: "0000000000000000001", oaId: OA, receivesNotifications: true },
    ]);
    const r = parseZaloAdmins(raw);
    expect(r).toHaveLength(2);
    expect(r.map((a) => a.receivesNotifications)).toEqual([false, true]);
  });

  // ── Per-entry validation drops bad rows, keeps valid siblings ───────────────
  test("drops entry with non-numeric or too-short uid", () => {
    expect(parseZaloAdmins(valid({ uid: "abc" }))).toEqual([]);
    expect(parseZaloAdmins(valid({ uid: "123" }))).toEqual([]);
  });

  test("drops entry with missing or empty name", () => {
    expect(parseZaloAdmins(valid({ name: "" }))).toEqual([]);
    expect(
      parseZaloAdmins(JSON.stringify([{ uid: "0000000000000000001", oaId: OA, receivesNotifications: true }])),
    ).toEqual([]);
  });

  test("drops entry with non-boolean receivesNotifications", () => {
    expect(parseZaloAdmins(valid({ receivesNotifications: "true" }))).toEqual([]);
    expect(parseZaloAdmins(valid({ receivesNotifications: 1 }))).toEqual([]);
  });

  test("drops non-object array elements but keeps valid siblings", () => {
    const raw = JSON.stringify([
      null,
      "x",
      5,
      { name: "OK", uid: "0000000000000000001", oaId: OA, receivesNotifications: true },
    ]);
    const r = parseZaloAdmins(raw);
    expect(r).toHaveLength(1);
    expect(r[0]!.name).toBe("OK");
  });
});
