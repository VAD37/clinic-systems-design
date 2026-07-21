/**
 * services/healthcheck/render.ts — Pure rendering of a HealthReport into an
 * email ({subject, text, html}). Kept separate from sending so it's unit-testable
 * and the body format can change without touching SMTP wiring.
 *
 * checkedAt is passed in (not read from the clock) so the output is deterministic.
 */

import type { HealthReport, Severity } from "./report";

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

const SEV_LABEL: Record<Severity, string> = {
  ok: "OK",
  warn: "WARN",
  down: "DOWN",
};

function escapeHtml(s: string): string {
  const map: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
  return s.replace(/[&<>"]/g, (ch) => map[ch] ?? ch);
}

/**
 * Render the health email.
 *
 * @param opts.alerts    — the alert lines to headline (deduped set from
 *                         alert-state). Defaults to `report.alerts` (all down).
 * @param opts.recovered — names of checks that just returned to normal; adds a
 *                         "Recovered" section and, when there are no active
 *                         alerts, flips the subject to `[RECOVERED]`.
 */
export function renderAlertEmail(
  report: HealthReport,
  checkedAt: Date,
  opts: { alerts?: string[]; recovered?: string[] } = {},
): RenderedEmail {
  const alerts = opts.alerts ?? report.alerts;
  const recovered = opts.recovered ?? [];
  const n = alerts.length;
  const plural = n === 1 ? "" : "s";
  const ts = checkedAt.toISOString();

  const subject =
    n > 0
      ? `[ALERT] Clinic health — ${n} issue${plural} need attention`
      : recovered.length > 0
        ? `[RECOVERED] Clinic health — ${recovered.length} check${recovered.length === 1 ? "" : "s"} back to normal`
        : `[OK] Clinic health — all checks passing`;

  const recoveredText = recovered.length > 0 ? [``, `Recovered:`, ...recovered.map((r) => `  ✓ ${r}`)] : [];
  const text = [
    `Clinic production health check — ${ts}`,
    ``,
    n > 0 ? `${n} serious issue${plural}:` : `No active alerts.`,
    ...alerts.map((a) => `  • ${a}`),
    ...recoveredText,
    ``,
    `Full board:`,
    ...report.checks.map((c) => `  [${SEV_LABEL[c.severity]}] ${c.name} — ${c.detail}`),
  ].join("\n");

  const rows = report.checks
    .map(
      (c) =>
        `<tr><td>${SEV_LABEL[c.severity]}</td><td>${escapeHtml(c.name)}</td>` +
        `<td>${escapeHtml(c.detail)}</td></tr>`,
    )
    .join("");

  const recoveredHtml =
    recovered.length > 0
      ? `<p><strong>Recovered:</strong> ${recovered.map((r) => escapeHtml(r)).join(", ")}</p>`
      : "";

  const heading = n > 0 ? `Clinic production health — ${n} issue${plural}` : `Clinic production health — recovered`;
  const html = [
    `<h2>${heading}</h2>`,
    `<p>${escapeHtml(ts)}</p>`,
    recoveredHtml,
    `<table border="1" cellpadding="6" cellspacing="0">`,
    `<tr><th>Severity</th><th>Check</th><th>Detail</th></tr>`,
    rows,
    `</table>`,
  ].join("");

  return { subject, text, html };
}
