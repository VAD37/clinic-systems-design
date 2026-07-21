/**
 * errors.ts — typed error model for the vietmis HTTP client.
 *
 * Every failure the client can produce is one of a small, closed set of kinds,
 * so callers can branch on `error.kind` with full type-safety instead of
 * string-matching messages. Pair with the `Result<T>` helpers below for a
 * throw-free API surface (`*Safe` methods on the facade).
 */

export type VietmisErrorKind =
  | "auth"      // session cookie invalid / login page returned / headless login failed
  | "http"      // server returned a non-2xx status
  | "not_found" // 404 or the requested entity does not exist
  | "network"   // fetch() rejected (DNS, connection reset, TLS, offline)
  | "timeout"   // our own deadline aborted the request
  | "parse";    // response arrived but yielded no usable structured data

export interface VietmisErrorMeta {
  status?: number;
  url?: string;
  cause?: unknown;
}

/** Base error — always carries a discriminating `kind`. */
export class VietmisError extends Error {
  readonly kind: VietmisErrorKind;
  readonly status?: number;
  readonly url?: string;
  override readonly cause?: unknown;

  constructor(kind: VietmisErrorKind, message: string, meta: VietmisErrorMeta = {}) {
    super(message);
    this.name = new.target.name;
    this.kind = kind;
    this.status = meta.status;
    this.url = meta.url;
    this.cause = meta.cause;
    // Restore prototype chain for `instanceof` across transpile targets.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class VietmisAuthError extends VietmisError {
  constructor(message: string, meta: VietmisErrorMeta = {}) {
    super("auth", message, meta);
  }
}
export class VietmisHttpError extends VietmisError {
  constructor(message: string, meta: VietmisErrorMeta = {}) {
    super("http", message, meta);
  }
}
export class VietmisNotFoundError extends VietmisError {
  constructor(message: string, meta: VietmisErrorMeta = {}) {
    super("not_found", message, meta);
  }
}
export class VietmisNetworkError extends VietmisError {
  constructor(message: string, meta: VietmisErrorMeta = {}) {
    super("network", message, meta);
  }
}
export class VietmisTimeoutError extends VietmisError {
  constructor(message: string, meta: VietmisErrorMeta = {}) {
    super("timeout", message, meta);
  }
}
export class VietmisParseError extends VietmisError {
  constructor(message: string, meta: VietmisErrorMeta = {}) {
    super("parse", message, meta);
  }
}

/** True for failures that a retry (possibly after re-auth) might clear. */
export function isTransient(err: VietmisError): boolean {
  if (err.kind === "network" || err.kind === "timeout") return true;
  if (err.kind === "http" && err.status !== undefined) return err.status >= 500;
  return false;
}

/** Normalize any thrown value into a VietmisError (never loses information). */
export function toVietmisError(err: unknown, url?: string): VietmisError {
  if (err instanceof VietmisError) return err;
  const name = (err as { name?: string } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") {
    return new VietmisTimeoutError("request timed out", { url, cause: err });
  }
  const message = err instanceof Error ? err.message : String(err);
  return new VietmisNetworkError(message, { url, cause: err });
}

// ── Result<T> — throw-free API for the "safe" methods ─────────────────────────

export type Ok<T> = { ok: true; value: T };
export type Err = { ok: false; error: VietmisError };
export type Result<T> = Ok<T> | Err;

export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}
export function err(error: VietmisError): Err {
  return { ok: false, error };
}

/** Run a promise and fold any throw into a `Result` with a typed error. */
export async function toResult<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return ok(await fn());
  } catch (e) {
    return err(toVietmisError(e));
  }
}
