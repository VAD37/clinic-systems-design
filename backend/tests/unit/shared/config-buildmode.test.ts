import { describe, test, expect } from "vitest";
import { deriveBuildMode, assertNoDebugEnvInProd, config } from "../../../src/shared/config";

/**
 * THE SAFETY CONTRACT (build-mode enum). A release/production build must ignore
 * every debug/reroute setting even when the env var is present. deriveBuildMode is
 * the single gate: NODE_ENV=production forces "release" regardless of BUILD_MODE,
 * and debug is strictly opt-in only outside production. config.debug.* read the
 * override env vars ONLY when the build is debug, so proving this derivation +
 * wiring proves the gate.
 */
describe("deriveBuildMode (safety gate)", () => {
  test("SAFETY: production + BUILD_MODE=debug → release (prod ignores the debug flag)", () => {
    expect(deriveBuildMode("production", "debug")).toBe("release");
  });

  test("production + no BUILD_MODE → release", () => {
    expect(deriveBuildMode("production", undefined)).toBe("release");
  });

  test("SAFETY: uppercase PRODUCTION + BUILD_MODE=debug → release (prod check fails safe)", () => {
    expect(deriveBuildMode("PRODUCTION", "debug")).toBe("release");
  });

  test("SAFETY: whitespace-padded ' production ' + BUILD_MODE=debug → release", () => {
    expect(deriveBuildMode(" production ", "debug")).toBe("release");
  });

  test("development + BUILD_MODE=debug → debug (opt-in honoured outside prod)", () => {
    expect(deriveBuildMode("development", "debug")).toBe("debug");
  });

  test("development + no BUILD_MODE → release (debug is opt-in, default off)", () => {
    expect(deriveBuildMode("development", undefined)).toBe("release");
  });

  test("development + BUILD_MODE=release → release", () => {
    expect(deriveBuildMode("development", "release")).toBe("release");
  });
});

describe("config build-mode wiring", () => {
  // config loads the ambient env file (.env.dev locally), which may select EITHER
  // mode — release by default, or debug when the dev stack is set up for Zalo reroute
  // testing (BUILD_MODE=debug + NOTIFY_OVERRIDE_*/DEBUG_ZALO_SEND). So assert the
  // wiring against deriveBuildMode for the ambient env instead of hardcoding a mode;
  // the SAFETY derivation itself is proven deterministically by the deriveBuildMode
  // tests above. This proves config is actually plumbed to that gate.
  const ambientMode = deriveBuildMode(process.env["NODE_ENV"] ?? "development", process.env["BUILD_MODE"]);

  test("buildMode + isDebugBuild are wired from deriveBuildMode for the ambient env", () => {
    expect(config.app.buildMode).toBe(ambientMode);
    expect(config.app.isDebugBuild).toBe(ambientMode === "debug");
  });

  test("debug overrides are gated on the build mode (release → null + send off)", () => {
    if (config.app.isDebugBuild) {
      // debug build: the gate is OPEN — the override env vars are read (values depend
      // on .env.dev, so only assert the gate is honoured, not specific values).
      expect(config.app.buildMode).toBe("debug");
    } else {
      // release build: debug/reroute env vars are NEVER read.
      expect(config.debug.notifyOverrideZaloId).toBeNull();
      expect(config.debug.notifyOverridePhone).toBeNull();
      expect(config.debug.notifyOverrideEmail).toBeNull();
      expect(config.debug.zaloSendEnabled).toBe(false);
    }
  });
});

/**
 * PROD FAIL-LOUD (R6). A production deploy carrying ANY debug/reroute env var is a
 * dangerous misconfiguration — a stray debug leftover could silence or misroute real
 * patient sends. assertNoDebugEnvInProd throws at config load so the container refuses
 * to boot instead of silently reverting. Pure — tested with synthetic env maps.
 */
describe("assertNoDebugEnvInProd (prod fail-loud gate)", () => {
  const clean = {}; // no debug vars

  test("prod + clean env → no throw", () => {
    expect(() => assertNoDebugEnvInProd("production", clean)).not.toThrow();
  });

  test("prod + BUILD_MODE=debug → throws", () => {
    expect(() => assertNoDebugEnvInProd("production", { BUILD_MODE: "debug" })).toThrow(/BUILD_MODE/);
  });

  test("prod + NOTIFY_OVERRIDE_ZALO_ID → throws", () => {
    expect(() => assertNoDebugEnvInProd("production", { NOTIFY_OVERRIDE_ZALO_ID: "123" })).toThrow(/NOTIFY_OVERRIDE_ZALO_ID/);
  });

  test("prod + NOTIFY_OVERRIDE_PHONE → throws", () => {
    expect(() => assertNoDebugEnvInProd("production", { NOTIFY_OVERRIDE_PHONE: "0900000000" })).toThrow(/NOTIFY_OVERRIDE_PHONE/);
  });

  test("prod + NOTIFY_OVERRIDE_EMAIL → throws", () => {
    expect(() => assertNoDebugEnvInProd("production", { NOTIFY_OVERRIDE_EMAIL: "x@y.z" })).toThrow(/NOTIFY_OVERRIDE_EMAIL/);
  });

  test("prod + DEBUG_ZALO_SEND=true → throws", () => {
    expect(() => assertNoDebugEnvInProd("production", { DEBUG_ZALO_SEND: "true" })).toThrow(/DEBUG_ZALO_SEND/);
  });

  test("SAFETY: uppercase PRODUCTION + debug var → still throws (prod normalized)", () => {
    expect(() => assertNoDebugEnvInProd("PRODUCTION", { BUILD_MODE: "debug" })).toThrow();
  });

  test("SAFETY: whitespace-padded ' production ' + debug var → still throws", () => {
    expect(() => assertNoDebugEnvInProd(" production ", { DEBUG_ZALO_SEND: "true" })).toThrow();
  });

  test("prod + BUILD_MODE=release (non-debug) → no throw", () => {
    expect(() => assertNoDebugEnvInProd("production", { BUILD_MODE: "release" })).not.toThrow();
  });

  test("prod + empty-string debug vars → no throw (presence means non-empty)", () => {
    expect(() =>
      assertNoDebugEnvInProd("production", { NOTIFY_OVERRIDE_PHONE: "", DEBUG_ZALO_SEND: "", BUILD_MODE: "" }),
    ).not.toThrow();
  });

  test("non-prod (development) + every debug var set → never throws", () => {
    expect(() =>
      assertNoDebugEnvInProd("development", {
        BUILD_MODE: "debug",
        NOTIFY_OVERRIDE_ZALO_ID: "123",
        NOTIFY_OVERRIDE_PHONE: "0900000000",
        NOTIFY_OVERRIDE_EMAIL: "x@y.z",
        DEBUG_ZALO_SEND: "true",
      }),
    ).not.toThrow();
  });

  test("names ALL offenders when several are present", () => {
    try {
      assertNoDebugEnvInProd("production", { BUILD_MODE: "debug", DEBUG_ZALO_SEND: "true" });
      throw new Error("expected throw");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      expect(msg).toContain("BUILD_MODE");
      expect(msg).toContain("DEBUG_ZALO_SEND");
    }
  });
});
