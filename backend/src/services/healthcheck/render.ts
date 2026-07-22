/**
 * services/healthcheck/render.ts — Pure rendering of a HealthReport into an
 * email ({subject, text, html}). Kept separate from sending so it's unit-testable
 * and the body format can change without touching SMTP wiring.
 *
 * checkedAt is passed in (not read from the clock) so the output is deterministic.
 */

import type { HealthReport, Severity } from "./report";
import type { BusinessSnapshot } from "./metrics";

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

// ── Business digest (daily 07:00 VN) ─────────────────────────────────────────
// A SEPARATE, informational-only email from the critical-alert one above. Kept
// pure + unit-tested; deterministic given (snapshot, generatedAt). Never bolt these
// numbers onto the alert email — that stays lean and alarm-only.

const BACKLOG_BUCKET_ORDER = ["0-1h", "1-24h", "1-7d", "7d+"] as const;

/** VN-local calendar day of `d` as "YYYY-MM-DD". Deterministic (fixed timezone). */
function vnDateStr(d: Date): string {
  // en-CA formats as YYYY-MM-DD; Asia/Ho_Chi_Minh has no DST so this is stable.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(d);
}

/** Human age from seconds: "3h", "2d", "45m", "12s". null/negative → "never". */
export function formatAge(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "never";
  if (seconds >= 86_400) return `${Math.floor(seconds / 86_400)}d`;
  if (seconds >= 3_600) return `${Math.floor(seconds / 3_600)}h`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds)}s`;
}

function backlogCount(snapshot: BusinessSnapshot, bucket: string): number {
  return snapshot.backlog.find((b) => b.ageBucket === bucket)?.pendingCount ?? 0;
}

/**
 * Render the daily business digest email. `generatedAt` fixes "yesterday" (the last
 * complete VN day, since the job runs 07:00 VN) and the report timestamp, so the
 * output is fully determined by its inputs.
 */
export function renderBusinessDigest(snapshot: BusinessSnapshot, generatedAt: Date): RenderedEmail {
  const ts = generatedAt.toISOString();

  // Weeks are zero-filled + newest-first, so [0] is this week and [1] is last week.
  const thisWeek = snapshot.weeklyNewPatients[0] ?? { isoWeek: "—", newPatients: 0, weekStart: "" };
  const lastWeek = snapshot.weeklyNewPatients[1] ?? { isoWeek: "—", newPatients: 0, weekStart: "" };
  const delta = thisWeek.newPatients - lastWeek.newPatients;
  const deltaStr = delta > 0 ? `+${delta}` : String(delta);

  // "Yesterday" = the day before the current VN day (job runs 07:00 VN → 00:00 UTC).
  const yesterday = vnDateStr(new Date(generatedAt.getTime() - 86_400_000));
  const y = snapshot.dailyMessages.find((r) => r.day === yesterday) ?? {
    day: yesterday,
    sent: 0,
    failed: 0,
    skipped: 0,
  };

  const subject =
    `[DIGEST] Clinic daily — ${thisWeek.newPatients} new patient${thisWeek.newPatients === 1 ? "" : "s"} this week, ` +
    `${y.sent} sent / ${y.failed} failed yesterday`;

  const backlogLine = BACKLOG_BUCKET_ORDER.map((b) => `${b}: ${backlogCount(snapshot, b)}`).join(" · ");

  const jobLinesText =
    snapshot.jobHealth.length > 0
      ? snapshot.jobHealth.map(
          (j) => `  ${j.jobName} — last success ${formatAge(j.lastSuccessAgeSeconds)} ago · ${j.failures24h} fail/24h`,
        )
      : ["  (no scheduler runs recorded yet)"];

  const text = [
    `Clinic daily digest — ${ts}`,
    ``,
    `New patients`,
    `  This week (${thisWeek.isoWeek}): ${thisWeek.newPatients}  (last week ${lastWeek.newPatients}, ${deltaStr})`,
    ``,
    `Messages yesterday (${y.day})`,
    `  sent ${y.sent} · failed ${y.failed} · skipped ${y.skipped}`,
    ``,
    `Workflow backlog: ${snapshot.backlogTotal} pending`,
    `  ${backlogLine}`,
    ``,
    `Job health (last success age · failures 24h)`,
    ...jobLinesText,
  ].join("\n");

  const jobRowsHtml =
    snapshot.jobHealth.length > 0
      ? snapshot.jobHealth
          .map(
            (j) =>
              `<tr><td>${escapeHtml(j.jobName)}</td><td>${escapeHtml(formatAge(j.lastSuccessAgeSeconds))}</td>` +
              `<td>${j.failures24h}</td><td>${j.runs24h}</td></tr>`,
          )
          .join("")
      : `<tr><td colspan="4">(no scheduler runs recorded yet)</td></tr>`;

  const html = [
    `<h2>Clinic daily digest</h2>`,
    `<p>${escapeHtml(ts)}</p>`,
    `<h3>New patients</h3>`,
    `<p>This week (${escapeHtml(thisWeek.isoWeek)}): <strong>${thisWeek.newPatients}</strong> ` +
      `(last week ${lastWeek.newPatients}, ${escapeHtml(deltaStr)})</p>`,
    `<h3>Messages yesterday (${escapeHtml(y.day)})</h3>`,
    `<p>sent <strong>${y.sent}</strong> · failed <strong>${y.failed}</strong> · skipped ${y.skipped}</p>`,
    `<h3>Workflow backlog: ${snapshot.backlogTotal} pending</h3>`,
    `<p>${escapeHtml(backlogLine)}</p>`,
    `<h3>Job health</h3>`,
    `<table border="1" cellpadding="6" cellspacing="0">`,
    `<tr><th>Job</th><th>Last success</th><th>Fail 24h</th><th>Runs 24h</th></tr>`,
    jobRowsHtml,
    `</table>`,
  ].join("");

  return { subject, text, html };
}
