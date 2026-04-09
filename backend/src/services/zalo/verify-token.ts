/**
 * verify-token.ts — Verify a Zalo Mini App access token against Zalo Open API.
 *
 * Zalo requires (since 2024-01-01) that servers include an `appsecret_proof`
 * header — HMAC-SHA256(access_token, ZALO_APP_SECRET) — when calling the
 * user profile endpoint. This proves the token belongs to your registered app.
 *
 * Reference: https://miniapp.zaloplatforms.com/documents/intro/authen-user/
 */

import { createHmac } from "node:crypto";
import { config } from "../../shared/config.js";
import type { ZaloGraphProfile } from "../../shared/schema.js";
import { logger } from "../../shared/logger.js";

const ZALO_GRAPH_URL = "https://graph.zalo.me/v2.0/me";
const FIELDS = "id,name,picture";

/**
 * Compute the appsecret_proof required by Zalo Open API.
 * HMAC-SHA256(access_token, zalo_app_secret)
 * Shared by all Zalo Graph API calls in this service layer.
 */
export function computeAppSecretProof(accessToken: string): string {
  return createHmac("sha256", config.zalo.secretKey())
    .update(accessToken)
    .digest("hex");
}

/**
 * Fetch and validate a Zalo user profile using their access token.
 *
 * @throws Error with a safe message if the token is invalid or Zalo returns error != 0.
 */
export async function verifyZaloToken(accessToken: string): Promise<ZaloGraphProfile> {
  const appsecretProof = computeAppSecretProof(accessToken);

  const url = new URL(ZALO_GRAPH_URL);
  url.searchParams.set("fields", FIELDS);

  const res = await fetch(url.toString(), {
    method: "GET",
    headers: {
      access_token: accessToken,
      appsecret_proof: appsecretProof,
    },
  });

  if (!res.ok) {
    throw new Error(`Zalo Graph API returned HTTP ${res.status}`);
  }
  const rawText = await res.text();
  logger.info("zalo", "Zalo Graph API response body", { body: rawText });
  const body = JSON.parse(rawText) as ZaloGraphProfile;

  if (body.error !== 0) {
    throw new Error(`Zalo token validation failed: ${body.message} (error=${body.error})`);
  }

  return body;
}
