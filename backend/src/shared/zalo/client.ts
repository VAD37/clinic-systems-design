/**
 * shared/zalo/client.ts — Centralized HTTP client for all Zalo API calls.
 *
 * Three Zalo API surfaces — all go through this module:
 *   OA API:  openapi.zalo.me              — messaging, contacts (callOaApi)
 *   ZBS API: business.openapi.zalo.me     — template send + management (callZbsApi)
 *   OAuth:   oauth.zaloapp.com            — token refresh (stays in auth.ts; different schema)
 *
 * Auth retry is built in: on auth error (-216/-220 for OA, -124 for ZBS),
 * the cache is invalidated and the request is retried once with a fresh token.
 *
 * Never import from services/ — this is a shared library.
 */

import { createHmac } from "node:crypto";

import { config }                                          from "../config";
import { getAccessToken, invalidateCache }                 from "./auth";
import { ZaloApiError, isAuthErrorCode, type ZaloApi, type ZaloRawResponse } from "./errors";

// ── Request options ──────────────────────────────────────────────────────────

export interface ZaloRequestOptions {
  /** HTTP method. Defaults to "POST". */
  method?: "GET" | "POST";
  /** Request body — serialized as JSON. Only used for POST. */
  body?: unknown;
  /** Query string parameters. Only used for GET. Values must already be encoded strings. */
  params?: Record<string, string>;
}

// ── Internal helpers ─────────────────────────────────────────────────────────

async function doFetch(
  base:    string,
  path:    string,
  options: ZaloRequestOptions,
  token:   string,
): Promise<ZaloRawResponse> {
  const method = options.method ?? "POST";

  let url = `${base}${path}`;
  if (method === "GET" && options.params) {
    const qs = new URLSearchParams(options.params).toString();
    url = `${url}?${qs}`;
  }

  const appsecretProof = createHmac("sha256", config.zalo.secretKey())
    .update(token)
    .digest("hex");

  const fetchInit: RequestInit = {
    method,
    headers: {
      "access_token": token,
      "appsecret_proof": appsecretProof,
      ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
    },
    ...(method === "POST" && options.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
  };

  const res = await fetch(url, fetchInit);
  const text = await res.text();

  let data: ZaloRawResponse;
  try {
    data = JSON.parse(text) as ZaloRawResponse;
  } catch {
    throw new ZaloApiError(
      -100,
      `Non-JSON response from ${base}${path} (HTTP ${res.status}): ${text.slice(0, 200)}`,
    );
  }

  if (res.status === 429) {
    throw new ZaloApiError(-32, data.message || "Rate limited by Zalo API", undefined, data);
  }

  return data;
}

async function callApi(
  base:    string,
  path:    string,
  options: ZaloRequestOptions,
  api:     ZaloApi,
): Promise<ZaloRawResponse> {
  const token = await getAccessToken();
  const data  = await doFetch(base, path, options, token);

  // Retry once on auth failure — scheduler may have refreshed tokens concurrently
  if (isAuthErrorCode(data.error, api)) {
    invalidateCache();
    const freshToken = await getAccessToken();
    return doFetch(base, path, options, freshToken);
  }

  return data;
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Call the Zalo OA API (openapi.zalo.me).
 * Handles GET (query params) and POST (JSON body) with built-in auth retry.
 *
 * @example
 *   // GET with query params
 *   const data = await callOaApi("/v3.0/oa/user/getlist", {
 *     method: "GET",
 *     params: { data: JSON.stringify({ phone }) },
 *   });
 *
 *   // POST with JSON body
 *   const data = await callOaApi("/v3.0/oa/message/cs", {
 *     body: { recipient: { user_id }, message: { text } },
 *   });
 */
export async function callOaApi(path: string, options: ZaloRequestOptions = {}): Promise<ZaloRawResponse> {
  return callApi(config.zalo.apiBase, path, options, "oa");
}

/**
 * Call the Zalo ZBS API (business.openapi.zalo.me).
 * Handles GET and POST with built-in auth retry.
 *
 * @example
 *   const data = await callZbsApi("/message/template", {
 *     body: { phone, template_id, template_data, tracking_id },
 *   });
 */
export async function callZbsApi(path: string, options: ZaloRequestOptions = {}): Promise<ZaloRawResponse> {
  return callApi(config.zalo.zbsApiBase, path, options, "zbs");
}
