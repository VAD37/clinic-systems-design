/**
 * Unit tests for the browser-free activity-change gate core
 * (checkActivityChangedFromItems) — the 5-min heartbeat's skip/scan decision.
 * Exercises the shared cache file directly (save/restore around each test so a
 * real dev .cache is never clobbered).
 */
import fs from "fs";
import path from "path";
import { describe, test, expect, beforeEach, afterAll } from "vitest";
import { config } from "../../../src/shared/config";
import {
  checkActivityChangedFromItems,
  type ActivityItem,
} from "../../../src/services/vietmis-crawler/activities";

const CACHE_FILE = path.join(config.cache.dir, "prescription-activity-cache.json");

function item(code: string, date: string): ActivityItem {
  return {
    code,
    patientName: "NGUYỄN VĂN A",
    patientId: "BN260318002",
    diagnosis: "Đau lưng",
    date,
    doctor: "Bs. X",
  };
}

let backup: string | null = null;

beforeEach(() => {
  // Snapshot + remove any existing cache so each test starts from a known state.
  backup = fs.existsSync(CACHE_FILE) ? fs.readFileSync(CACHE_FILE, "utf-8") : null;
  if (fs.existsSync(CACHE_FILE)) fs.rmSync(CACHE_FILE);
});

afterAll(() => {
  // Restore the pre-test cache exactly (or leave it removed if there was none).
  if (backup !== null) {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, backup, "utf-8");
  } else if (fs.existsSync(CACHE_FILE)) {
    fs.rmSync(CACHE_FILE);
  }
});

describe("checkActivityChangedFromItems", () => {
  test("empty feed → unchanged (nothing to compare, no scan)", () => {
    const res = checkActivityChangedFromItems([]);
    expect(res.changed).toBe(false);
    expect(fs.existsSync(CACHE_FILE)).toBe(false);
  });

  test("first run with no cache → changed, and writes the cache baseline", () => {
    const res = checkActivityChangedFromItems([item("DT260318003", "hôm nay 09:00")]);
    expect(res.changed).toBe(true);
    expect(fs.existsSync(CACHE_FILE)).toBe(true);
    const cached = JSON.parse(fs.readFileSync(CACHE_FILE, "utf-8"));
    expect(cached.firstCode).toBe("DT260318003");
    expect(cached.firstDate).toBe("hôm nay 09:00");
  });

  test("identical first item → unchanged (skip scan)", () => {
    checkActivityChangedFromItems([item("DT260318003", "hôm nay 09:00")]);
    const res = checkActivityChangedFromItems([item("DT260318003", "hôm nay 09:00")]);
    expect(res.changed).toBe(false);
  });

  test("new first code → changed", () => {
    checkActivityChangedFromItems([item("DT260318003", "hôm nay 09:00")]);
    const res = checkActivityChangedFromItems([item("DT260318004", "hôm nay 09:00")]);
    expect(res.changed).toBe(true);
  });

  test("same code but new date (edit / re-issue) → changed", () => {
    checkActivityChangedFromItems([item("DT260318003", "hôm nay 09:00")]);
    const res = checkActivityChangedFromItems([item("DT260318003", "hôm nay 10:15")]);
    expect(res.changed).toBe(true);
  });
});
