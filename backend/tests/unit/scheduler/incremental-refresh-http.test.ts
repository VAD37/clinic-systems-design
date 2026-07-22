/**
 * Unit tests for the HTTP-wired incremental prescription refresh orchestration.
 *
 * Drives runIncrementalPrescriptionRefresh with fully mocked deps (injected
 * VietmisClient slice + DB writers) — no Postgres, no browser — to lock in the
 * behaviour that must stay parity-identical to the old browser scan:
 *   - activity-change gate: no change → skip WITHOUT scanning
 *   - newest-first scan with bulk new-vs-existing dedup
 *   - patient dedup within a single run
 *   - per-page early-stop when a page is fully known in the DB
 *   - maxPatients cap → stoppedReason, stop
 *   - a login failure surfaces as a thrown error (so the login probe catches it)
 */
import { describe, test, expect, vi } from "vitest";
import type { CrawlerPrescriptionListRow } from "../../../src/shared/schema";
import {
  runIncrementalPrescriptionRefresh,
  type IncrementalRefreshClient,
  type IncrementalRefreshDeps,
} from "../../../src/services/scheduler/incremental-prescription-refresh";
import { VietmisAuthError } from "../../../src/services/vietmis-http";

function row(code: string, patientCode = "BN260330001"): CrawlerPrescriptionListRow {
  return {
    rowId: code,
    prescriptionCode: code,
    patient: { name: "TEST", patientCode, genderRaw: "Nam", ageRaw: "35" },
    diagnosis: "d",
    revisitDateRaw: "",
    doctorName: "Bs. T",
    createdDateRaw: "30/03/2026 09:00",
    createdAt: null,
  };
}

/** Mock client whose scanPrescriptionListPages faithfully mirrors the real one:
 *  iterate pages in order, honour maxPages, break on an empty page or when
 *  onPage returns true. */
function makeClient(opts: {
  activities?: unknown[];
  activitiesError?: Error;
  pages?: CrawlerPrescriptionListRow[][];
  scanSpy?: () => void;
}): IncrementalRefreshClient {
  return {
    getActivities: async () => {
      if (opts.activitiesError) throw opts.activitiesError;
      return (opts.activities ?? []) as never;
    },
    getPatientProfile: async () => {
      throw new Error("getPatientProfile should not be called (syncPatient is mocked)");
    },
    getPrescriptionDetail: async () => {
      throw new Error("getPrescriptionDetail should not be called (syncPrescription is mocked)");
    },
    scanPrescriptionListPages: async (onPage, o) => {
      opts.scanSpy?.();
      const pages = opts.pages ?? [];
      const maxPages = o?.maxPages ?? 10;
      for (let i = 0; i < pages.length && i < maxPages; i++) {
        if (pages[i].length === 0) break;
        const stop = await onPage(pages[i], i + 1);
        if (stop) break;
      }
    },
  };
}

/** Build a full deps bag (all mocked). `existing` codes are treated as already
 *  in the DB, so they are deduped out of the scan. */
function makeDeps(
  client: IncrementalRefreshClient,
  overrides: {
    changed?: boolean;
    existing?: string[];
  } = {},
): IncrementalRefreshDeps & {
  syncPatient: ReturnType<typeof vi.fn>;
  syncPrescription: ReturnType<typeof vi.fn>;
  processDeliveryWorkflow: ReturnType<typeof vi.fn>;
} {
  const existing = new Set(overrides.existing ?? []);
  return {
    client,
    checkActivityChanged: () => ({ changed: overrides.changed ?? true }),
    getExistingCodes: async (codes: string[]) =>
      new Set(codes.filter((c) => existing.has(c))),
    drainPending: async () => ({ processed: 0 }),
    syncPatient: vi.fn(async () => {}),
    syncPrescription: vi.fn(async () => {}),
    processDeliveryWorkflow: vi.fn(async () => {}),
  };
}

describe("runIncrementalPrescriptionRefresh (HTTP orchestration)", () => {
  test("no activity change → skipped, never scans", async () => {
    const scanSpy = vi.fn();
    const client = makeClient({ pages: [[row("DT260330003")]], scanSpy });
    const deps = makeDeps(client, { changed: false });

    const summary = await runIncrementalPrescriptionRefresh({}, deps);

    expect(summary.skipped).toBe(true);
    expect(summary.collectedPrescriptions).toBe(0);
    expect(scanSpy).not.toHaveBeenCalled();
    expect(deps.syncPatient).not.toHaveBeenCalled();
    expect(deps.syncPrescription).not.toHaveBeenCalled();
  });

  test("change → scans and syncs only the new (not-yet-in-DB) rows", async () => {
    const client = makeClient({
      activities: [{ code: "DT260330005" }],
      pages: [[row("DT260330005"), row("DT260330004"), row("DT260330003")]],
    });
    // DT260330003 already in DB → deduped out; page still has a new row so no early-stop.
    const deps = makeDeps(client, { changed: true, existing: ["DT260330003"] });

    const summary = await runIncrementalPrescriptionRefresh({}, deps);

    expect(summary.skipped).toBe(false);
    expect(summary.collectedPrescriptions).toBe(3); // counts all rows scanned
    expect(summary.syncedPrescriptions).toBe(2);    // only the 2 new ones
    expect(deps.syncPrescription).toHaveBeenCalledTimes(2);
    expect(deps.processDeliveryWorkflow).toHaveBeenCalledTimes(2);
    const synced = deps.syncPrescription.mock.calls.map((c) => (c[0] as CrawlerPrescriptionListRow).prescriptionCode);
    expect(synced).toEqual(["DT260330005", "DT260330004"]);
  });

  test("dedups the patient across multiple new prescriptions in one run", async () => {
    const client = makeClient({
      pages: [[
        row("DT260330006", "BN1"),
        row("DT260330005", "BN1"),
        row("DT260330004", "BN2"),
      ]],
    });
    const deps = makeDeps(client, { changed: true });

    const summary = await runIncrementalPrescriptionRefresh({}, deps);

    expect(summary.syncedPrescriptions).toBe(3);
    expect(summary.syncedPatients).toBe(2); // BN1 synced once, BN2 once
    expect(deps.syncPatient).toHaveBeenCalledTimes(2);
    expect(deps.syncPatient.mock.calls.map((c) => c[0])).toEqual(["BN1", "BN2"]);
  });

  test("stops paginating when a whole page is already known in the DB", async () => {
    const client = makeClient({
      pages: [
        [row("DT260330005"), row("DT260330004")], // page 1: all new
        [row("DT260330003"), row("DT990000001")], // page 2: all known → early-stop
        [row("DT260330001")],                      // page 3: must NOT be reached
      ],
    });
    const deps = makeDeps(client, {
      changed: true,
      existing: ["DT260330003", "DT990000001", "DT260330001"],
    });

    const summary = await runIncrementalPrescriptionRefresh({}, deps);

    // pages 1 + 2 scanned (4 rows); page 3 never reached → 5 would mean it leaked.
    expect(summary.collectedPrescriptions).toBe(4);
    expect(summary.syncedPrescriptions).toBe(2);
  });

  test("maxPatients cap sets stoppedReason and halts", async () => {
    const client = makeClient({
      pages: [[row("DT260330006", "BN1"), row("DT260330005", "BN2")]],
    });
    const deps = makeDeps(client, { changed: true });

    const summary = await runIncrementalPrescriptionRefresh({ maxPatients: 1 }, deps);

    expect(summary.stoppedReason).toBe("maxPatients:1");
    expect(summary.syncedPatients).toBe(1);
    // Second row's patient (BN2) hit the cap before syncing → its prescription not synced.
    expect(summary.syncedPrescriptions).toBe(1);
  });

  test("row missing a patient code counts as failed and is skipped", async () => {
    const client = makeClient({ pages: [[row("DT260330006", "")]] });
    const deps = makeDeps(client, { changed: true });

    const summary = await runIncrementalPrescriptionRefresh({}, deps);

    expect(summary.failed).toBe(1);
    expect(summary.syncedPrescriptions).toBe(0);
    expect(deps.syncPatient).not.toHaveBeenCalled();
  });

  test("a login failure propagates as a thrown VietmisAuthError (login probe catches it)", async () => {
    const client = makeClient({
      activitiesError: new VietmisAuthError("login rejected — credentials or form fields invalid"),
    });
    const deps = makeDeps(client, { changed: true });

    await expect(runIncrementalPrescriptionRefresh({}, deps)).rejects.toThrow(/login rejected/);
    expect(deps.syncPrescription).not.toHaveBeenCalled();
  });
});
