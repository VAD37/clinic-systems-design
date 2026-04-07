/**
 * Live Zalo auth tests — validates token file and refresh flow.
 *
 * ⚠ Hits real Zalo OAuth API. Run explicitly:
 *   cd backend && npm run test:zalo
 *
 * Prerequisites:
 *   Paste valid tokens into .secrets/zalo-tokens.json
 */

import { describe, test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { config } from "../../src/shared/config";
import { getAccessToken, refreshTokens } from "../../src/shared/zalo/auth";

const tokensPath = resolve(config.zalo.secretsDir, "zalo-tokens.json");

interface TokenFile {
  access_token:  string;
  refresh_token: string;
  expires_at:    string;
}

async function readTokens(): Promise<TokenFile> {
  const raw = await readFile(tokensPath, "utf-8");
  return JSON.parse(raw) as TokenFile;
}

describe("Zalo auth", () => {
  test("getAccessToken returns valid non-empty token", async () => {
    const token = await getAccessToken();
    expect(token).toBeTruthy();
    expect(token.length).toBeGreaterThan(10);
    console.log(`  access_token: ${token.slice(0, 15)}...`);
  });

  test("refreshTokens rotates token pair and writes new file", async () => {
    const before = await readTokens();
    expect(before.access_token).toBeTruthy();
    expect(before.refresh_token).toBeTruthy();

    await refreshTokens();

    const after = await readTokens();
    expect(after.access_token).toBeTruthy();
    expect(after.refresh_token).toBeTruthy();
    expect(after.access_token).not.toBe(before.access_token);
    expect(after.refresh_token).not.toBe(before.refresh_token);
    expect(new Date(after.expires_at).getTime()).toBeGreaterThan(Date.now());

    console.log(`  old access: ${before.access_token.slice(0, 15)}...`);
    console.log(`  new access: ${after.access_token.slice(0, 15)}...`);
    console.log(`  expires_at: ${after.expires_at}`);
  });
});
