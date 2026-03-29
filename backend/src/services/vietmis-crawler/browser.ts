import { chromium, type Browser, type BrowserContext } from "playwright";
import { config } from "../../shared/config";

let browser: Browser | null = null;
let context: BrowserContext | null = null;

export async function getBrowserContext(): Promise<BrowserContext> {
  if (context) return context;

  browser = await chromium.launch({
    headless: config.vietmis.headless,
    args: [
      "--no-sandbox",            // required on RPi5 / Linux docker
      "--disable-setuid-sandbox",
    ],
  });

  context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36",
    viewport: { width: 1280, height: 800 },
  });

  return context;
}

export async function closeBrowser(): Promise<void> {
  await context?.close();
  await browser?.close();
  context = null;
  browser = null;
}
