/**
 * run-auth-get-test.ts — Smoke test direct authenticated GET detail endpoints.
 *
 * Purpose:
 *   Validate whether direct HTTP GET requests (without page.goto for each detail page)
 *   can fetch usable HTML for vietmis detail endpoints using the same logged-in session.
 *
 * CLI:
 *   npm run test:crawler:get-auth
 *   npm run test:crawler:get-auth -- --presc=DT260225004 --patient=BN260225002
 */

import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage } from "../auth";
import { config } from "../../../shared/config";

type ProbeTarget = {
  label: string;
  url: string;
  expectedMarkers: string[];
};

type ProbeResult = {
  label: string;
  status: number;
  contentType: string;
  bodySize: number;
  loginFallback: boolean;
  hasExpectedMarkers: boolean;
  sample: string;
};

function parseArgs(): Record<string, string> {
  return Object.fromEntries(
    process.argv.slice(2).map((arg) => {
      const [key, value] = arg.replace(/^--/, "").split("=");
      return [key, value ?? "true"];
    }),
  );
}

function isLikelyLoginHtml(html: string): boolean {
  const lowered = html.toLowerCase();
  return (
    lowered.includes("a_login_username") ||
    lowered.includes("a_login_password") ||
    lowered.includes("quên mật khẩu") ||
    lowered.includes("forgot password") ||
    lowered.includes("tên đăng nhập")
  );
}

function normalizeSnippet(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 220);
}

async function probe(target: ProbeTarget, page: import("playwright").Page): Promise<ProbeResult> {
  const response = await page.request.get(target.url, { timeout: 30000 });
  const body = await response.text();
  const lowered = body.toLowerCase();

  const hasExpectedMarkers = target.expectedMarkers.every((marker) =>
    lowered.includes(marker.toLowerCase()),
  );

  return {
    label: target.label,
    status: response.status(),
    contentType: response.headers()["content-type"] ?? "",
    bodySize: Buffer.byteLength(body, "utf8"),
    loginFallback: isLikelyLoginHtml(body),
    hasExpectedMarkers,
    sample: normalizeSnippet(body),
  };
}

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`  PASS ✓  ${label}`);
    passed++;
  } else {
    console.log(`  FAIL ✗  ${label}`);
    console.log(`          expected: ${JSON.stringify(expected)}`);
    console.log(`          actual:   ${JSON.stringify(actual)}`);
    failed++;
  }
}

async function main(): Promise<void> {
  const args = parseArgs();
  const prescriptionCode = args.presc ?? "DT260225004";
  const patientCode = args.patient ?? "BN260225002";

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  const targets: ProbeTarget[] = [
    {
      label: `presc/${prescriptionCode}`,
      url: `${config.vietmis.baseUrl}/presc/${prescriptionCode}`,
      expectedMarkers: [prescriptionCode, "chẩn đoán"],
    },
    {
      label: `patient/${patientCode}`,
      url: `${config.vietmis.baseUrl}/patient/${patientCode}`,
      expectedMarkers: [patientCode, "họ tên"],
    },
  ];

  try {
    for (const target of targets) {
      console.log(`\n[GET] ${target.label}`);
      console.log(`  URL: ${target.url}`);

      const result = await probe(target, page);

      console.log(`  status=${result.status}`);
      console.log(`  content-type=${result.contentType || "(empty)"}`);
      console.log(`  bodySize=${result.bodySize}`);
      console.log(`  sample="${result.sample}"`);

      check(`${target.label} returns 2xx/3xx`, result.status < 400, true);
      check(`${target.label} body non-empty`, result.bodySize > 500, true);
      check(`${target.label} not login fallback`, result.loginFallback, false);
      check(`${target.label} contains expected markers`, result.hasExpectedMarkers, true);
    }
  } finally {
    await closeBrowser();
  }

  if (failed > 0) {
    console.error(`\nFAIL: ${failed} auth GET test(s) failed`);
    process.exit(1);
  }

  console.log(`\nPASS: ${passed} auth GET test(s) passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
