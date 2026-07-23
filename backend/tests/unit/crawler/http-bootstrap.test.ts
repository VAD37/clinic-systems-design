/**
 * Unit tests for the HTTP-only from-scratch bootstrap orchestration.
 *
 * Drives runHttpBootstrap with a FAKE vietmis-http client (returns a canned
 * prescription list across pages, with duplicate patient codes) + FAKE sync
 * helpers (record their calls) — no network, no DB, no browser. Proves the
 * orchestration only: prescription-list drain, distinct-code dedup, deterministic
 * (sorted) iteration, the maxPages bound, and that one failing code is counted
 * but does not abort the batch.
 */
import { describe, test, expect, vi } from "vitest";
import type { CrawlerPrescriptionListRow } from "../../../src/shared/schema";
import {
  runHttpBootstrap,
  type HttpBootstrapClient,
  type HttpBootstrapDeps,
} from "../../../src/services/crawler/http-bootstrap";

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

/** Fake client whose scanPrescriptionListPages faithfully mirrors the real one:
 *  iterate pages in order, honour maxPages, break on an empty page or when
 *  onPage returns true. Records the maxPages it was handed, and the order of
 *  client ops (getActivities vs scan) so tests can assert the session is
 *  validated/re-authed BEFORE the un-wrapped scan runs. */
function makeClient(pages: CrawlerPrescriptionListRow[][]): {
  client: HttpBootstrapClient;
  scanCalls: Array<{ maxPages: number | undefined }>;
  callOrder: string[];
} {
  const scanCalls: Array<{ maxPages: number | undefined }> = [];
  const callOrder: string[] = [];
  const client: HttpBootstrapClient = {
    getActivities: async () => {
      callOrder.push("getActivities");
      return [];
    },
    scanPrescriptionListPages: async (onPage, opts) => {
      callOrder.push("scan");
      scanCalls.push({ maxPages: opts?.maxPages });
      const maxPages = opts?.maxPages ?? 10;
      for (let i = 0; i < pages.length && i < maxPages; i++) {
        if (pages[i].length === 0) break;
        const stop = await onPage(pages[i], i + 1);
        if (stop) break;
      }
    },
  };
  return { client, scanCalls, callOrder };
}

/** A deps bag with recording fakes. Optionally make one code's sync throw. */
function makeDeps(
  client: HttpBootstrapClient,
  overrides: {
    throwPrescriptionCode?: string;
    throwPatientCode?: string;
  } = {},
): HttpBootstrapDeps & {
  syncPrescription: ReturnType<typeof vi.fn>;
  syncPatient: ReturnType<typeof vi.fn>;
} {
  const syncPrescription = vi.fn(async (r: CrawlerPrescriptionListRow) => {
    if (overrides.throwPrescriptionCode && r.prescriptionCode === overrides.throwPrescriptionCode) {
      throw new Error(`boom presc ${r.prescriptionCode}`);
    }
  });
  const syncPatient = vi.fn(async (code: string) => {
    if (overrides.throwPatientCode && code === overrides.throwPatientCode) {
      throw new Error(`boom patient ${code}`);
    }
  });
  return { client, syncPrescription, syncPatient };
}

describe("runHttpBootstrap (HTTP-only bootstrap orchestration)", () => {
  test("validates the session via getActivities BEFORE the un-wrapped scan", async () => {
    // scanPrescriptionListPages is deliberately NOT withReauth-wrapped, so a
    // stale __s__ cookie would send the login page straight into the scan and
    // abort the bootstrap with no re-login. The fix runs a withReauth data
    // method (getActivities) first — exactly like incremental-prescription-refresh.
    const { client, callOrder } = makeClient([[row("DT01", "BN1")]]);
    const deps = makeDeps(client);

    await runHttpBootstrap(deps);

    expect(callOrder).toEqual(["getActivities", "scan"]);
    // getActivities must precede scan (session validated/re-authed first).
    expect(callOrder.indexOf("getActivities")).toBeLessThan(callOrder.indexOf("scan"));
  });

  test("a stale session that re-auths in getActivities lets the scan proceed", async () => {
    // Model the real client's self-heal: the first getActivities hits a stale
    // cookie (VietmisAuthError) then, because getActivities IS withReauth-wrapped,
    // re-logs in and resolves. The scan then runs against the fresh session.
    const scanCalls: Array<{ maxPages: number | undefined }> = [];
    let activityAttempts = 0;
    const client: HttpBootstrapClient = {
      getActivities: async () => {
        activityAttempts++;
        // withReauth transparently retries once on a stale cookie; from the
        // caller's view getActivities simply resolves after re-login.
        return [];
      },
      scanPrescriptionListPages: async (onPage, opts) => {
        // Would throw on a stale cookie if getActivities had not re-authed first.
        scanCalls.push({ maxPages: opts?.maxPages });
        await onPage([row("DT01", "BN1")], 1);
      },
    };
    const deps = makeDeps(client);

    const result = await runHttpBootstrap(deps);

    expect(activityAttempts).toBe(1);
    expect(scanCalls.length).toBe(1);
    expect(result.prescriptionsSynced).toBe(1);
    expect(result.failures).toBe(0);
  });

  test("syncs each distinct patient once and every prescription, in sorted order", async () => {
    // Two pages, patient codes duplicated across rows (BN1 in DT01 + DT04).
    const { client } = makeClient([
      [row("DT02", "BN2"), row("DT01", "BN1")],
      [row("DT04", "BN1"), row("DT03", "BN3")],
    ]);
    const deps = makeDeps(client);

    const result = await runHttpBootstrap(deps);

    expect(result.prescriptionsSeen).toBe(4);       // raw rows across both pages
    expect(result.patientsSynced).toBe(3);          // BN1 deduped → BN1/BN2/BN3
    expect(result.prescriptionsSynced).toBe(4);
    expect(result.failures).toBe(0);

    // Distinct patients, each synced exactly once, deterministic sorted order.
    expect(deps.syncPatient.mock.calls.map((c) => c[0])).toEqual(["BN1", "BN2", "BN3"]);
    // Every prescription synced, deterministic sorted order.
    const synced = deps.syncPrescription.mock.calls.map(
      (c) => (c[0] as CrawlerPrescriptionListRow).prescriptionCode,
    );
    expect(synced).toEqual(["DT01", "DT02", "DT03", "DT04"]);
  });

  test("defaults to a drain-all page budget (no early-stop, all pages seen)", async () => {
    const { client, scanCalls } = makeClient([
      [row("DT02", "BN2")],
      [row("DT01", "BN1")],
    ]);
    const deps = makeDeps(client);

    const result = await runHttpBootstrap(deps);

    expect(result.prescriptionsSeen).toBe(2); // both pages drained
    // A large drain-all budget is passed through (not the client's small default).
    expect(scanCalls[0].maxPages).toBeGreaterThanOrEqual(1000);
  });

  test("respects an explicit maxPages bound", async () => {
    const { client, scanCalls } = makeClient([
      [row("DT02", "BN2")],
      [row("DT01", "BN1")], // page 2 must NOT be drained
    ]);
    const deps = makeDeps(client);

    const result = await runHttpBootstrap(deps, { maxPages: 1 });

    expect(scanCalls[0].maxPages).toBe(1);
    expect(result.prescriptionsSeen).toBe(1);
    expect(result.prescriptionsSynced).toBe(1);
    expect(deps.syncPatient.mock.calls.map((c) => c[0])).toEqual(["BN2"]);
    expect(
      deps.syncPrescription.mock.calls.map((c) => (c[0] as CrawlerPrescriptionListRow).prescriptionCode),
    ).toEqual(["DT02"]);
  });

  test("a throwing prescription sync is counted as a failure but does not abort the rest", async () => {
    const { client } = makeClient([[row("DT01", "BN1"), row("DT02", "BN2"), row("DT03", "BN3")]]);
    const deps = makeDeps(client, { throwPrescriptionCode: "DT02" });

    const result = await runHttpBootstrap(deps);

    expect(result.failures).toBe(1);
    expect(result.prescriptionsSynced).toBe(2); // DT01 + DT03 still synced
    // All three were still attempted (batch not aborted at DT02).
    expect(deps.syncPrescription).toHaveBeenCalledTimes(3);
  });

  test("a throwing patient sync is counted as a failure but does not abort the rest", async () => {
    const { client } = makeClient([[row("DT01", "BN1"), row("DT02", "BN2"), row("DT03", "BN3")]]);
    const deps = makeDeps(client, { throwPatientCode: "BN2" });

    const result = await runHttpBootstrap(deps);

    expect(result.failures).toBe(1);
    expect(result.patientsSynced).toBe(2);          // BN1 + BN3
    expect(deps.syncPatient).toHaveBeenCalledTimes(3); // BN2 still attempted
    // A failed patient does not stop its (or others') prescriptions from syncing.
    expect(result.prescriptionsSynced).toBe(3);
  });

  test("runs without a syncPatient dep (patients skipped, prescriptions still synced)", async () => {
    const { client } = makeClient([[row("DT02", "BN2"), row("DT01", "BN1")]]);
    const deps: HttpBootstrapDeps = {
      client,
      syncPrescription: vi.fn(async () => {}),
      // no syncPatient
    };

    const result = await runHttpBootstrap(deps);

    expect(result.patientsSynced).toBe(0);
    expect(result.prescriptionsSynced).toBe(2);
    expect(result.failures).toBe(0);
  });

  test("empty prescription list → nothing synced, no failures", async () => {
    const { client } = makeClient([]);
    const deps = makeDeps(client);

    const result = await runHttpBootstrap(deps);

    expect(result).toEqual({
      prescriptionsSeen: 0,
      patientsSynced: 0,
      prescriptionsSynced: 0,
      failures: 0,
    });
    expect(deps.syncPatient).not.toHaveBeenCalled();
    expect(deps.syncPrescription).not.toHaveBeenCalled();
  });
});
