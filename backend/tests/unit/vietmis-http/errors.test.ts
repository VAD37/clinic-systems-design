import { describe, it, expect } from "vitest";
import {
  VietmisTimeoutError,
  VietmisNetworkError,
  VietmisHttpError,
  VietmisAuthError,
  isTransient,
  toVietmisError,
  toResult,
  ok,
  err,
} from "../../../src/services/vietmis-http/errors";

describe("vietmis-http errors", () => {
  it("classifies AbortError/TimeoutError as timeout", () => {
    const e = toVietmisError({ name: "TimeoutError", message: "x" });
    expect(e).toBeInstanceOf(VietmisTimeoutError);
    expect(e.kind).toBe("timeout");
  });

  it("classifies unknown throws as network", () => {
    const e = toVietmisError(new Error("boom"));
    expect(e).toBeInstanceOf(VietmisNetworkError);
    expect(e.kind).toBe("network");
    expect(e.message).toBe("boom");
  });

  it("passes through existing VietmisErrors unchanged", () => {
    const original = new VietmisAuthError("nope");
    expect(toVietmisError(original)).toBe(original);
  });

  it("marks network/timeout/5xx as transient, 4xx/auth as not", () => {
    expect(isTransient(new VietmisNetworkError("x"))).toBe(true);
    expect(isTransient(new VietmisTimeoutError("x"))).toBe(true);
    expect(isTransient(new VietmisHttpError("x", { status: 503 }))).toBe(true);
    expect(isTransient(new VietmisHttpError("x", { status: 400 }))).toBe(false);
    expect(isTransient(new VietmisAuthError("x"))).toBe(false);
  });

  it("toResult folds success and failure into a Result", async () => {
    const good = await toResult(async () => 42);
    expect(good).toEqual(ok(42));
    const bad = await toResult(async () => {
      throw new VietmisAuthError("dead");
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.kind).toBe("auth");
  });

  it("ok/err constructors shape correctly", () => {
    expect(ok("v")).toEqual({ ok: true, value: "v" });
    const e = new VietmisNetworkError("z");
    expect(err(e)).toEqual({ ok: false, error: e });
  });
});
