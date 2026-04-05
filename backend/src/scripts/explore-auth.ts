/**
 * explore-auth.ts — Smoke test direct authenticated GET detail endpoints.
 *
 * Purpose:
 *   Validate whether direct HTTP GET requests (without page.goto for each detail page)
 *   can fetch usable HTML for vietmis detail endpoints using the same logged-in session.
 *
 * CLI:
 *   npx tsx --env-file=../.env src/scripts/explore-auth.ts
 *   npx tsx --env-file=../.env src/scripts/explore-auth.ts -- --presc=DT260225004 --patient=BN260225002
 */

import { getBrowserContext, closeBrowser } from "../services/vietmis-crawler/browser";
import { getLoggedInPage } from "../services/vietmis-crawler/auth";
import { config } from "../shared/config";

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

      console.log(`  returns 2xx/3xx: ${result.status < 400}`);
      console.log(`  body non-empty: ${result.bodySize > 500}`);
      console.log(`  not login fallback: ${!result.loginFallback}`);
      console.log(`  contains expected markers: ${result.hasExpectedMarkers}`);
    }
  } finally {
    await closeBrowser();
  }

  console.log("\nDone.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
