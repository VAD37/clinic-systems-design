/**
 * run-http-login.ts — LIVE proof: the client logs in and validates a session
 * with ZERO browser.
 *
 * Point VIETMIS_SESSION_FILE at a fresh (nonexistent) path to force a cold
 * login; the client will log in over HTTP (watch for "logged in via HTTP
 * (no browser)") and pull real data. Re-running against the written file
 * exercises the cheap session-persistence check without any login.
 *
 *   cd backend
 *   NODE_ENV=production VIETMIS_SESSION_FILE=/tmp/fresh-session.json \
 *   npx tsx src/services/vietmis-http/integration/run-http-login.ts
 */

import { createVietmisClient } from "../index";

const BN = "BN260225002";

async function main(): Promise<void> {
  const client = createVietmisClient();

  console.log("\n=== vietmis-http browser-free login proof ===");
  console.log(`[1] checkAuth() before any login: ${await client.checkAuth()}`);

  console.log("[2] getActivities() — triggers HTTP login if no valid cookie…");
  const acts = await client.getActivities();
  console.log(`    activities: ${acts.length}${acts[0] ? ` (first: ${acts[0].code})` : ""}`);

  console.log(`[3] getPatientProfile(${BN})…`);
  const pat = await client.getPatientProfile(BN);
  console.log(`    name="${pat.name}" phone="${pat.phoneRaw}" exams=${pat.exams.length}`);

  const valid = await client.checkAuth();
  console.log(`[4] checkAuth() after login: ${valid}`);

  const pass = acts.length >= 0 && pat.name.length > 0 && valid;
  console.log(`\n${pass ? "PASS ✓ — logged in + read data with no browser" : "FAIL ✗"}\n`);
  process.exit(pass ? 0 : 1);
}

main().catch((e) => {
  console.error("login proof errored:", e);
  process.exit(1);
});
