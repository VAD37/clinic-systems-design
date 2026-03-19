import type { Page, Request as PWRequest } from "playwright";

/**
 * Intercepts XHR/fetch calls made by the page and captures JSON responses.
 *
 * vietmis.vn is server-rendered but almost certainly loads table data via
 * internal API calls. Navigate to the page that shows the data you want,
 * watch the Network tab in DevTools, and note the URL pattern.
 * Set urlPattern to that pattern (e.g. "/api/patients" or "/data/appointment").
 *
 * Once you have the pattern, you can replay those requests directly with
 * the session cookies — no need for a full browser on every run.
 */
export async function interceptApiCall<T = unknown>(
  page: Page,
  urlPattern: string | RegExp,
  trigger: () => Promise<void>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`[intercept] timed out waiting for: ${urlPattern}`));
    }, 30_000);

    page.on("response", async (response) => {
      const url = response.url();
      const matches =
        typeof urlPattern === "string"
          ? url.includes(urlPattern)
          : urlPattern.test(url);

      if (!matches) return;

      clearTimeout(timeout);
      try {
        const data = (await response.json()) as T;
        console.log(`[intercept] captured ${url}`);
        resolve(data);
      } catch (err) {
        reject(err);
      }
    });

    trigger().catch(reject);
  });
}

/**
 * Log all network requests matching a pattern — use this during development
 * to discover what API calls the site makes when you navigate to a data page.
 */
export function debugLogRequests(page: Page, urlFilter?: string): void {
  page.on("request", (req: PWRequest) => {
    const url = req.url();
    if (!urlFilter || url.includes(urlFilter)) {
      console.log(`[network] ${req.method()} ${url}`);
    }
  });
}
