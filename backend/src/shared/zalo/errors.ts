/**
 * shared/zalo/errors.ts — Centralized Zalo API error handling.
 *
 * Three separate error code registries:
 *   - OA API   (openapi.zalo.me)          — messaging, contacts, content
 *   - ZBS API  (business.openapi.zalo.me)  — template management + send via SĐT/UID
 *   - OAuth    (oauth.zaloapp.com)          — token refresh
 *
 * Error codes overlap between OA and ZBS with different meanings, so every
 * ZaloApiError carries the source `api` to look up the right description.
 */

// ── API source ──────────────────────────────────────────────────────────────

export type ZaloApi = "oa" | "zbs" | "oauth";

// ── Error categories ────────────────────────────────────────────────────────

export type ZaloErrorCategory =
  | "auth"        // token issues — may be recoverable via refresh
  | "rate_limit"  // back off and retry
  | "quota"       // daily/monthly sending limits exhausted
  | "delivery"    // message can't be delivered to this recipient
  | "template"    // template config/data issue
  | "permission"  // app/OA doesn't have required permission or setup
  | "payment"     // ZBS/ZCA billing issue
  | "client"      // bad request from our side
  | "server"      // Zalo is down
  | "unknown";    // unmapped error code

// ── Error entry type ────────────────────────────────────────────────────────

interface ZaloErrorEntry {
  description: string;
  category:    ZaloErrorCategory;
}

// ── OAuth error codes (oauth.zaloapp.com) ───────────────────────────────────

export const OAUTH_ERROR_CODES: Record<number, ZaloErrorEntry> = {
  [-14014]: { description: "Invalid refresh token — get new tokens from Zalo API Explorer",  category: "auth" },
};

// ── OA API error codes (openapi.zalo.me) ────────────────────────────────────

export const OA_ERROR_CODES: Record<number, ZaloErrorEntry> = {
  // ── Auth ─────────────────────────────────────────────────────────────────
  [-216]:  { description: "Access token is invalid",                          category: "auth" },
  [-220]:  { description: "Access token expired or removed",                  category: "auth" },

  // ── Rate limit ───────────────────────────────────────────────────────────
  [-32]:   { description: "Rate limit — exceeded requests/minute",            category: "rate_limit" },

  // ── Quota ────────────────────────────────────────────────────────────────
  [-211]:  { description: "Out of quota for this feature",                    category: "quota" },
  [-218]:  { description: "Out of quota — too many messages to this user",    category: "quota" },

  // ── Delivery ─────────────────────────────────────────────────────────────
  [-200]:  { description: "Send message failed",                              category: "delivery" },
  [-213]:  { description: "User has not followed OA",                         category: "delivery" },
  [-217]:  { description: "User blocked invitation from OA",                  category: "delivery" },
  [-227]:  { description: "User banned or inactive >45 days",                 category: "delivery" },
  [-230]:  { description: "User has not interacted with OA in 7 days",        category: "delivery" },
  [-232]:  { description: "User has no interaction or last interaction expired", category: "delivery" },
  [-234]:  { description: "Cannot send at night (22:00–06:00)",               category: "delivery" },
  [-244]:  { description: "User restricted this message type from OA",        category: "delivery" },

  // ── Permission ───────────────────────────────────────────────────────────
  [-204]:  { description: "Official Account is disabled/deleted",             category: "permission" },
  [-205]:  { description: "Official Account does not exist",                  category: "permission" },
  [-209]:  { description: "API not supported — app not activated",            category: "permission" },
  [-212]:  { description: "App has not registered this API",                  category: "permission" },
  [-219]:  { description: "App is removed or disabled",                       category: "permission" },
  [-221]:  { description: "OA needs verification to use this feature",        category: "permission" },
  [-223]:  { description: "OA has not authorized this API / article quota exceeded", category: "permission" },
  [-224]:  { description: "OA needs tier package upgrade",                    category: "permission" },
  [-235]:  { description: "API not supported for this OA type",               category: "permission" },
  [-248]:  { description: "Violates platform standards",                      category: "permission" },

  // ── Payment ──────────────────────────────────────────────────────────────
  [-320]:  { description: "Need Zalo Cloud Account connection for paid features", category: "payment" },
  [-321]:  { description: "Zalo Cloud Account out of money",                  category: "payment" },

  // ── Client errors ────────────────────────────────────────────────────────
  [-100]:  { description: "attachment_id expired — re-upload attachment",      category: "client" },
  [-201]:  { description: "Parameter is invalid",                             category: "client" },
  [-210]:  { description: "Parameter exceeds allowable limit",                category: "client" },
  [-233]:  { description: "Message type invalid or not supported",            category: "client" },
  [-238]:  { description: "asset_id already used or disabled",                category: "client" },
  [-240]:  { description: "V2 API shutdown — switch to V3",                   category: "client" },
  [-241]:  { description: "Free asset_id already used",                       category: "client" },
  [-242]:  { description: "Invalid appsecret_proof",                          category: "client" },

  // ── Other ────────────────────────────────────────────────────────────────
  [-214]:  { description: "Article is being processed — retry later",         category: "server" },
  [-237]:  { description: "Group chat expired — renew service",               category: "client" },
  [-249]:  { description: "Template does not support send via UID",           category: "template" },
  [-403]:  { description: "OA is not in this group",                          category: "permission" },
  [-1340]: { description: "Form not found",                                   category: "client" },
  [-1341]: { description: "OA has no access to this form",                    category: "permission" },
};

// ── ZBS API error codes (business.openapi.zalo.me) ──────────────────────────

export const ZBS_ERROR_CODES: Record<number, ZaloErrorEntry> = {
  // ── Auth ─────────────────────────────────────────────────────────────────
  [-124]:  { description: "Access token invalid",                             category: "auth" },
  [-1241]: { description: "Invalid appsecret_proof",                          category: "auth" },

  // ── Template management ──────────────────────────────────────────────────
  [-1091]: { description: "Cannot edit template — not rejected or from admin tool", category: "template" },
  [-112]:  { description: "Template data type not defined",                   category: "template" },
  [-1132]: { description: "Template must contain at least 1 button",          category: "template" },

  // ── Template data (common send errors) ───────────────────────────────────
  [-109]:  { description: "Template ID invalid",                              category: "template" },
  [-110]:  { description: "Zalo app version unsupported — user needs update", category: "delivery" },
  [-111]:  { description: "Template data empty",                              category: "template" },
  [-1121]: { description: "Parameter exceeds max length",                     category: "template" },
  [-1122]: { description: "Missing required template parameter",              category: "template" },
  [-1123]: { description: "QR code cannot be generated",                      category: "template" },
  [-1124]: { description: "Parameter has invalid format",                     category: "template" },
  [-113]:  { description: "Button invalid",                                   category: "template" },
  [-1131]: { description: "Invalid button content/URL format",                category: "template" },
  [-116]:  { description: "Text content invalid",                             category: "template" },
  [-117]:  { description: "OA/App not authorized for this template",          category: "permission" },
  [-121]:  { description: "Body data empty",                                  category: "template" },
  [-122]:  { description: "Body format invalid — must be JSON",               category: "client" },
  [-130]:  { description: "Content exceeds 100k character limit",             category: "template" },
  [-131]:  { description: "Template not approved",                            category: "template" },
  [-132]:  { description: "Parameter invalid",                                category: "template" },
  [-249]:  { description: "Template does not support send via UID",           category: "template" },

  // ── Permission / app setup ───────────────────────────────────────────────
  [-101]:  { description: "Application invalid",                              category: "permission" },
  [-103]:  { description: "Application not activated",                        category: "permission" },
  [-104]:  { description: "App secret key invalid",                           category: "permission" },
  [-106]:  { description: "Method unsupported",                               category: "client" },
  [-120]:  { description: "OA has no permission — needs service package",     category: "permission" },
  [-1202]: { description: "OA has no permission for media resources",         category: "permission" },
  [-125]:  { description: "Official Account ID invalid",                      category: "permission" },
  [-127]:  { description: "Test template can only be sent to admin",          category: "permission" },
  [-135]:  { description: "No permission to send via phone — OA not verified or free plan", category: "permission" },
  [-1351]: { description: "OA blocked from phone send due to violation",      category: "permission" },
  [-136]:  { description: "ZBS Account association required",                 category: "permission" },
  [-138]:  { description: "App has no permission for this feature",           category: "permission" },
  [-1381]: { description: "Extension not granted ZBS Account permission by OA", category: "permission" },

  // ── Payment / billing ────────────────────────────────────────────────────
  [-115]:  { description: "ZBS Account out of balance",                       category: "payment" },
  [-126]:  { description: "Out of quota (development mode)",                  category: "payment" },
  [-137]:  { description: "ZBS Account charge failure",                       category: "payment" },

  // ── Delivery ─────────────────────────────────────────────────────────────
  [-108]:  { description: "Phone number invalid",                             category: "delivery" },
  [-118]:  { description: "Zalo account does not exist or is disabled",       category: "delivery" },
  [-139]:  { description: "User refused to receive this template type",       category: "delivery" },
  [-140]:  { description: "User not eligible per current delivery policy",    category: "delivery" },
  [-141]:  { description: "User refused messages via phone from this OA",     category: "delivery" },

  // ── Quota / sending limits ───────────────────────────────────────────────
  [-144]:  { description: "Daily phone template quota exceeded",              category: "quota" },
  [-1441]: { description: "Monthly promotion quota exceeded",                 category: "quota" },
  [-145]:  { description: "OA not permitted to send this template type",      category: "permission" },
  [-147]:  { description: "Template daily sending quota exceeded",            category: "quota" },
  [-1471]: { description: "Monthly promotion limit for this user exceeded",   category: "quota" },
  [-1472]: { description: "Daily promotion limit for this user exceeded",     category: "quota" },
  [-160]:  { description: "Daily create/edit template quota exceeded",        category: "quota" },

  // ── Client errors ────────────────────────────────────────────────────────
  [-100]:  { description: "Unknown error — retry later",                      category: "server" },
  [-107]:  { description: "Message ID invalid",                               category: "client" },
  [-153]:  { description: "Data is invalid",                                  category: "client" },
  [-158]:  { description: "Uploaded file exceeds allowed size",               category: "client" },
  [-159]:  { description: "Uploaded file format not allowed",                 category: "client" },
  [-161]:  { description: "sending_mode has invalid value",                   category: "client" },
  [-162]:  { description: "Cannot send this template type on this endpoint",  category: "client" },

  // ── Journey ──────────────────────────────────────────────────────────────
  [-148]:  { description: "Journey token missing",                            category: "client" },
  [-149]:  { description: "Journey token invalid",                            category: "client" },
  [-1491]: { description: "Journey token type invalid for this template",     category: "client" },
  [-150]:  { description: "Journey token expired",                            category: "client" },

  // ── E2EE / RSA ───────────────────────────────────────────────────────────
  [-142]:  { description: "RSA key not exist — call create RSA key API",      category: "client" },
  [-143]:  { description: "RSA key already exists — call get RSA key API",    category: "client" },
  [-151]:  { description: "Not an E2EE template",                             category: "client" },
  [-152]:  { description: "Failed to get E2EE key",                           category: "server" },
};

// ── Auth error code sets (for retry logic in send.ts) ───────────────────────

/** OA API codes that indicate an invalid/expired access token */
export const OA_AUTH_CODES  = new Set([-216, -220]);

/** ZBS API codes that indicate an invalid/expired access token */
export const ZBS_AUTH_CODES = new Set([-124]);

/** Check if an error code is an auth error for the given API */
export function isAuthErrorCode(code: number, api: ZaloApi): boolean {
  if (api === "oa")  return OA_AUTH_CODES.has(code);
  if (api === "zbs") return ZBS_AUTH_CODES.has(code);
  return false;
}

// ── Error lookup ────────────────────────────────────────────────────────────

const REGISTRIES: Record<ZaloApi, Record<number, ZaloErrorEntry>> = {
  oauth: OAUTH_ERROR_CODES,
  oa:    OA_ERROR_CODES,
  zbs:   ZBS_ERROR_CODES,
};

/**
 * Look up an error code. Tries the specified API registry first,
 * then falls back to the other registries.
 */
export function lookupError(code: number, api?: ZaloApi): ZaloErrorEntry | undefined {
  if (api) {
    const entry = REGISTRIES[api][code];
    if (entry) return entry;
  }
  // Fallback: try all registries (oauth → oa → zbs)
  return OAUTH_ERROR_CODES[code] ?? OA_ERROR_CODES[code] ?? ZBS_ERROR_CODES[code];
}

// ── Error class ─────────────────────────────────────────────────────────────

/**
 * Base error for all Zalo API failures. Carries structured info for callers
 * to make decisions (retry? skip? alert?).
 */
export class ZaloApiError extends Error {
  /** Numeric error code from Zalo API response */
  readonly code: number;
  /** Human-readable description of what this code means */
  readonly description: string;
  /** Error category for programmatic handling */
  readonly category: ZaloErrorCategory;
  /** Raw message string from the Zalo API response */
  readonly zaloMessage: string;
  /** Which API returned this error */
  readonly api: ZaloApi | undefined;
  /** Full raw JSON body returned by Zalo — source of truth for debugging */
  readonly rawResponse: unknown;

  constructor(code: number, zaloMessage: string, api?: ZaloApi, rawResponse?: unknown) {
    const known = lookupError(code, api);
    const description = known?.description ?? `Unknown Zalo error (${code})`;
    const category = known?.category ?? "unknown";

    // Zalo's message is the primary string; our description is supplementary context
    const prefix = api ? `[Zalo/${api} ${code}]` : `[Zalo ${code}]`;
    super(`${prefix} ${zaloMessage} (${description})`);
    this.name = "ZaloApiError";
    this.code = code;
    this.description = description;
    this.category = category;
    this.zaloMessage = zaloMessage;
    this.api = api;
    this.rawResponse = rawResponse ?? null;
  }

  /** Auth errors that may be fixed by refreshing the token */
  get isAuthError(): boolean { return this.category === "auth"; }

  /** Rate limit — caller should back off */
  get isRateLimit(): boolean { return this.category === "rate_limit"; }

  /** Quota exhausted — daily/monthly limits hit */
  get isQuotaError(): boolean { return this.category === "quota"; }

  /** Delivery failure — this recipient can't be reached this way */
  get isDeliveryError(): boolean { return this.category === "delivery"; }

  /** Template misconfiguration — fix template before retrying */
  get isTemplateError(): boolean { return this.category === "template"; }

  /** App/OA permission or setup issue — fix before retrying */
  get isPermissionError(): boolean { return this.category === "permission"; }

  /** ZBS/ZCA billing issue — top up account */
  get isPaymentError(): boolean { return this.category === "payment"; }

  /** Transient server error — may succeed on retry */
  get isServerError(): boolean { return this.category === "server"; }

  /** Whether retrying with the same parameters might succeed */
  get isRetryable(): boolean {
    return this.category === "rate_limit"
        || this.category === "server"
        || this.category === "auth";
  }
}

// ── Response handler ────────────────────────────────────────────────────────

export interface ZaloRawResponse {
  error:   number;
  message: string;
  data?:   Record<string, unknown>;
}

/**
 * Check a Zalo API response and throw ZaloApiError if error !== 0.
 * @param api — which API returned this (for correct error code lookup)
 */
export function assertZaloSuccess(response: ZaloRawResponse, context?: string, api?: ZaloApi): void {
  if (response.error === 0) return;

  const err = new ZaloApiError(response.error, response.message, api, response);

  if (context) {
    err.message = `${context}: ${err.message}`;
  }

  throw err;
}

/**
 * Format a Zalo error code for logging. Returns human-readable string
 * even for unknown codes.
 */
export function describeZaloError(code: number, api?: ZaloApi): string {
  const known = lookupError(code, api);
  if (known) return `${code} (${known.description})`;
  return `${code} (unknown)`;
}
