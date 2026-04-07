/**
 * zalo-auth.ts — Validate Zalo tokens and test refresh flow.
 *
 * Prerequisites:
 *   1. Get tokens from Zalo API Explorer (developers.zalo.me → Tools → API Explorer)
 *   2. Paste access_token + refresh_token into .secrets/zalo-tokens.json
 *
 * Run:
 *   cd backend && npx tsx src/scripts/zalo-auth.ts
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { config } from "../shared/config";
import { getAccessToken, refreshTokens } from "../shared/zalo/auth";

async function run(): Promise<void> {
  const tokensPath = resolve(config.zalo.secretsDir, "zalo-tokens.json");

  // 1. Read current tokens file
  console.log(`\n── Reading ${tokensPath}`);
  let raw: string;
  try {
    raw = await readFile(tokensPath, "utf-8");
  } catch {
    console.error("✗ Cannot read .secrets/zalo-tokens.json");
    console.error("  Create the file and paste tokens from Zalo API Explorer.");
    process.exit(1);
  }

  const tokens = JSON.parse(raw) as { access_token: string; refresh_token: string; expires_at: string };

  if (!tokens.access_token || !tokens.refresh_token) {
    console.error("✗ access_token or refresh_token is empty.");
    console.error("  Get tokens from: Zalo for Developers → Tools → API Explorer");
    process.exit(1);
  }

  console.log(`  access_token:  ${tokens.access_token.slice(0, 15)}...`);
  console.log(`  refresh_token: ${tokens.refresh_token.slice(0, 15)}...`);
  console.log(`  expires_at:    ${tokens.expires_at || "(not set)"}`);

  // 2. Validate current access token
  console.log("\n── Validating current access token...");
  try {
    const token = await getAccessToken();
    console.log(`  ✓ getAccessToken() returned: ${token.slice(0, 15)}...`);
  } catch (err) {
    console.error(`  ✗ getAccessToken() failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. Test refresh
  console.log("\n── Testing token refresh...");
  try {
    await refreshTokens();
    const newRaw = await readFile(tokensPath, "utf-8");
    const newTokens = JSON.parse(newRaw) as typeof tokens;
    console.log(`  ✓ Refresh successful!`);
    console.log(`  new access_token:  ${newTokens.access_token.slice(0, 15)}...`);
    console.log(`  new refresh_token: ${newTokens.refresh_token.slice(0, 15)}...`);
    console.log(`  new expires_at:    ${newTokens.expires_at}`);
  } catch (err) {
    console.error(`  ✗ Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    console.error("  If refresh token expired (>3 months), get new tokens from Zalo API Explorer.");
  }

  console.log("\n── Done.\n");
}

run().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
