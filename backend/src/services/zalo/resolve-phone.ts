/**
 * resolve-phone.ts — Helpers for resolving a Zalo Mini App phone number.
 *
 * Flow:
 *   1. Mini app sends Authorization Bearer token to the backend.
 *   2. Backend checks the cached phone in `zalo_contacts`.
 *   3. On cache miss, the backend exchanges the one-time `getPhoneNumber()` token
 *      via Zalo Graph API and stores the result for later reuse.
 *
 * Auth note — Zalo uses different schemes per endpoint:
 *   /v2.0/me       → appsecret_proof: HMAC-SHA256(access_token, app_secret)
 *   /v2.0/me/info  → secret_key: <raw app secret>
 */

import { config } from "../../shared/config.js";
import { computeAppSecretProof } from "./verify-token.js";
import type {
  MiniAppPhoneResolveRequest,
  ZaloGraphPhoneResponse,
} from "../../shared/schema.js";

const ZALO_GRAPH_PHONE_URL = "https://graph.zalo.me/v2.0/me/info";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseMiniAppPhoneResolveBody(body: unknown): MiniAppPhoneResolveRequest {
  if (!isRecord(body)) return {};

  const tokenRaw = body["token"];
  if (tokenRaw !== undefined && typeof tokenRaw !== "string") return {};
  const token = typeof tokenRaw === "string" ? tokenRaw.trim() : undefined;

  const userIdRaw = body["userId"];
  if (userIdRaw !== undefined && typeof userIdRaw !== "string") return {};
  const userId = typeof userIdRaw === "string" ? userIdRaw.trim() : undefined;

  return {
    token:  token  ? token  : undefined,
    userId: userId ? userId : undefined,
  };
}

export function extractPhoneNumberFromZaloResponse(value: unknown): string | null {
  if (!isRecord(value)) return null;

  const error = value["error"];
  if (typeof error === "number" && error !== 0) return null;

  const data = value["data"];
  if (!isRecord(data)) return null;

  const number = data["number"];
  if (typeof number !== "string") return null;

  const phone = number.trim();
  return phone.length > 0 ? phone : null;
}

export async function fetchPhoneNumberFromZalo(
  accessToken: string,
  token: string,
): Promise<string | null> {
  const res = await fetch(ZALO_GRAPH_PHONE_URL, {
    method: "GET",
    headers: {
      access_token: accessToken,
      code: token,
      secret_key: config.zalo.secretKey(),
      appsecret_proof: computeAppSecretProof(accessToken),
    },
  });

  if (!res.ok) {
    throw new Error(`Zalo phone API returned HTTP ${res.status}`);
  }

  const body = await res.json() as ZaloGraphPhoneResponse;
  const phone = extractPhoneNumberFromZaloResponse(body);
  if (phone) return phone;

  throw new Error(`Zalo phone lookup failed: ${body.message || "unknown error"}`);
}
