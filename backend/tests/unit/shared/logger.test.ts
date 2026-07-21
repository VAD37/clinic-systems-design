/**
 * logger.test.ts — Phase D structured logger.
 *
 * Covers the JSON-lines file format, correlationId hoisting, size-based rotation,
 * and the warn/error-only DB severity sink (ops_log) with loop-safe error swallow.
 *
 * File-writing tests redirect the logger's target to an OS temp dir via
 * __setLogTargetForTests so the real backend/logs/ is never touched.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The ops_log sink talks to the DB — mock the client so these stay unit tests.
vi.mock("../../../src/db/client", () => ({
  query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
}));

import {
  logger,
  setDbLogger,
  formatJsonLine,
  rotateLogs,
  __setLogTargetForTests,
  type LogEntry,
} from "../../../src/shared/logger";
import { insertOpsLog } from "../../../src/shared/db/ops-log";
import { query } from "../../../src/db/client";

const TS = "2026-07-22T01:02:03.000Z";

function tmpLogFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "logtest-"));
  return path.join(dir, "app.log");
}

// ── JSON-lines file format ──────────────────────────────────────────────────────

describe("formatJsonLine", () => {
  test("emits valid JSON with msg/level/service/ts (message renamed to msg)", () => {
    const o = JSON.parse(
      formatJsonLine({ ts: TS, level: "warn", service: "scheduler", message: "hello" }),
    ) as Record<string, unknown>;
    expect(o).toMatchObject({ ts: TS, level: "warn", service: "scheduler", msg: "hello" });
    expect(o["message"]).toBeUndefined();
  });

  test("omits meta and correlationId when absent", () => {
    const o = JSON.parse(
      formatJsonLine({ ts: TS, level: "info", service: "api", message: "x" }),
    ) as Record<string, unknown>;
    expect("meta" in o).toBe(false);
    expect("correlationId" in o).toBe(false);
  });

  test("hoists a string correlationId from meta to the top level", () => {
    const o = JSON.parse(
      formatJsonLine({
        ts: TS,
        level: "error",
        service: "cron",
        message: "boom",
        meta: { correlationId: "run-42", patient: "BN99" },
      }),
    ) as Record<string, unknown>;
    expect(o["correlationId"]).toBe("run-42");
    // stripped from the nested meta so it is not duplicated
    expect(o["meta"]).toEqual({ patient: "BN99" });
  });

  test("omits meta entirely when correlationId was its only key", () => {
    const o = JSON.parse(
      formatJsonLine({ ts: TS, level: "warn", service: "cron", message: "m", meta: { correlationId: "abc" } }),
    ) as Record<string, unknown>;
    expect(o["correlationId"]).toBe("abc");
    expect("meta" in o).toBe(false);
  });

  test("does not hoist a non-string correlationId", () => {
    const o = JSON.parse(
      formatJsonLine({ ts: TS, level: "warn", service: "cron", message: "m", meta: { correlationId: 7 } }),
    ) as Record<string, unknown>;
    expect("correlationId" in o).toBe(false);
    expect(o["meta"]).toEqual({ correlationId: 7 });
  });
});

// ── Rotation ────────────────────────────────────────────────────────────────────

describe("rotateLogs", () => {
  const created: string[] = [];
  afterEach(() => {
    for (const f of created.splice(0)) {
      try { fs.rmSync(path.dirname(f), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  test("does nothing while under the size threshold", () => {
    const file = tmpLogFile();
    created.push(file);
    fs.writeFileSync(file, "small");
    rotateLogs(file, 1000, 5);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(`${file}.1`)).toBe(false);
  });

  test("rolls the live file to .1 once it exceeds the threshold", () => {
    const file = tmpLogFile();
    created.push(file);
    fs.writeFileSync(file, "x".repeat(200));
    rotateLogs(file, 100, 5);
    expect(fs.existsSync(file)).toBe(false); // renamed away; next append recreates
    expect(fs.readFileSync(`${file}.1`, "utf8").length).toBe(200);
  });

  test("cycles archives and drops the oldest beyond keepFiles", () => {
    const file = tmpLogFile();
    created.push(file);
    // Seed: live file (over threshold) + 3 existing archives, keep = 3.
    fs.writeFileSync(file, "L".repeat(200));
    fs.writeFileSync(`${file}.1`, "A1");
    fs.writeFileSync(`${file}.2`, "A2");
    fs.writeFileSync(`${file}.3`, "A3"); // oldest — must be dropped
    rotateLogs(file, 100, 3);
    expect(fs.readFileSync(`${file}.1`, "utf8")).toBe("L".repeat(200)); // live → .1
    expect(fs.readFileSync(`${file}.2`, "utf8")).toBe("A1");            // .1 → .2
    expect(fs.readFileSync(`${file}.3`, "utf8")).toBe("A2");            // .2 → .3
    expect(fs.existsSync(`${file}.4`)).toBe(false);                     // never exceeds keep
  });
});

describe("logger file output + rotation via public logger", () => {
  let file: string;
  beforeEach(() => {
    file = tmpLogFile();
    __setLogTargetForTests({ file, maxBytes: 200, keepFiles: 3 });
  });
  afterEach(() => {
    __setLogTargetForTests(null); // restore real defaults
    try { fs.rmSync(path.dirname(file), { recursive: true, force: true }); } catch { /* ignore */ }
  });

  test("writes one JSON object per line to the file", () => {
    logger.warn("svc", "line-one", { a: 1 });
    logger.error("svc", "line-two");
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(first).toMatchObject({ level: "warn", service: "svc", msg: "line-one", meta: { a: 1 } });
  });

  test("rotation keeps at most keepFiles archives when writing past the threshold", () => {
    for (let i = 0; i < 80; i++) logger.info("svc", `message number ${i} padding padding padding`, { i });
    expect(fs.existsSync(file)).toBe(true);      // live file always exists after a write
    expect(fs.existsSync(`${file}.1`)).toBe(true); // at least one rotation happened
    expect(fs.existsSync(`${file}.4`)).toBe(false); // keepFiles = 3 → never a .4
  });
});

// ── DB severity sink (ops_log) ───────────────────────────────────────────────────

describe("ops_log severity sink", () => {
  beforeEach(() => {
    vi.mocked(query).mockClear();
    vi.mocked(query).mockResolvedValue({ rows: [], rowCount: 0 } as never);
  });

  test("info is NOT written to ops_log", async () => {
    await insertOpsLog({ ts: TS, level: "info", service: "s", message: "noisy" });
    expect(query).not.toHaveBeenCalled();
  });

  test("warn and error ARE written to ops_log", async () => {
    await insertOpsLog({ ts: TS, level: "warn", service: "s", message: "w" });
    await insertOpsLog({ ts: TS, level: "error", service: "s", message: "e" });
    expect(query).toHaveBeenCalledTimes(2);
  });

  test("a throwing DB is swallowed — insertOpsLog never rejects", async () => {
    vi.mocked(query).mockRejectedValueOnce(new Error("db down"));
    await expect(insertOpsLog({ ts: TS, level: "error", service: "s", message: "e" })).resolves.toBeUndefined();
  });
});

describe("logger DB sink wiring is loop-safe", () => {
  afterEach(() => {
    // Reset the sink so a throwing test sink cannot leak into other suites.
    setDbLogger(async () => {});
    __setLogTargetForTests(null);
  });

  test("invokes the sink for warn and error", async () => {
    __setLogTargetForTests({ file: tmpLogFile(), maxBytes: 10_000_000, keepFiles: 5 });
    const seen: LogEntry[] = [];
    setDbLogger(async (e) => { seen.push(e); });
    logger.info("svc", "i");
    logger.warn("svc", "w");
    logger.error("svc", "e");
    await new Promise((r) => setImmediate(r));
    // logger forwards every level; the *sink* is what filters info (tested above).
    expect(seen.map((e) => e.level)).toEqual(["info", "warn", "error"]);
  });

  test("a synchronously-throwing sink does not throw out of logger.error", () => {
    __setLogTargetForTests({ file: tmpLogFile(), maxBytes: 10_000_000, keepFiles: 5 });
    setDbLogger((() => { throw new Error("sync sink boom"); }) as unknown as (e: LogEntry) => Promise<void>);
    expect(() => logger.error("svc", "still fine")).not.toThrow();
  });

  test("a rejecting sink does not throw out of logger.error", () => {
    __setLogTargetForTests({ file: tmpLogFile(), maxBytes: 10_000_000, keepFiles: 5 });
    setDbLogger(async () => { throw new Error("async sink boom"); });
    expect(() => logger.error("svc", "still fine")).not.toThrow();
  });
});
