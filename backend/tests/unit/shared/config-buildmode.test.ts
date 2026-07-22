import { describe, test, expect } from "vitest";
import { deriveBuildMode, config } from "../../../src/shared/config";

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
  // The test process loads .env.dev (NODE_ENV=development, no BUILD_MODE) → release
  // build. Proves config uses deriveBuildMode and that config.debug.* are null in a
  // non-debug build (the env vars are not read).
  test("default (non-debug) build exposes release + null debug overrides", () => {
    expect(config.app.buildMode).toBe("release");
    expect(config.app.isDebugBuild).toBe(false);
    expect(config.debug.notifyOverrideZaloId).toBeNull();
    expect(config.debug.notifyOverridePhone).toBeNull();
    expect(config.debug.notifyOverrideEmail).toBeNull();
  });
});
