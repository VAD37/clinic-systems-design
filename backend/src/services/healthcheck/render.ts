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

export function renderAlertEmail(report: HealthReport, checkedAt: Date): RenderedEmail {
  const n = report.alerts.length;
  const plural = n === 1 ? "" : "s";
  const subject = `[ALERT] Clinic health — ${n} issue${plural} need attention`;
  const ts = checkedAt.toISOString();

  const text = [
    `Clinic production health check — ${ts}`,
    ``,
    `${n} serious issue${plural}:`,
    ...report.alerts.map((a) => `  • ${a}`),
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

  const html = [
    `<h2>Clinic production health — ${n} issue${plural}</h2>`,
    `<p>${escapeHtml(ts)}</p>`,
    `<table border="1" cellpadding="6" cellspacing="0">`,
    `<tr><th>Severity</th><th>Check</th><th>Detail</th></tr>`,
    rows,
    `</table>`,
  ].join("");

  return { subject, text, html };
}
