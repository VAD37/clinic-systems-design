/**
 * services/healthcheck/notify.ts — Delivery side of the health report.
 *   - sendAlertEmail: SMTP via the Gmail account already used by NocoDB (NC_SMTP_*).
 *   - pingHealthchecks: the external dead-man's-switch. Pinged on every completed
 *     run; if the ping stops arriving (api/VM down), Healthchecks.io alerts the
 *     operator — the one failure mode this in-process job can't self-report.
 *
 * Both are best-effort: a delivery failure is logged, never thrown past the job.
 */

import nodemailer from "nodemailer";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import type { RenderedEmail } from "./render";

export async function sendAlertEmail(email: RenderedEmail): Promise<void> {
  const { smtp, healthcheck } = config;
  if (!smtp.host || !healthcheck.alertEmail) {
    logger.warn("healthcheck", "SMTP or alert recipient not configured — email skipped", {
      haveHost: Boolean(smtp.host),
      haveRecipient: Boolean(healthcheck.alertEmail),
    });
    return;
  }

  const transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465, // implicit TLS on 465; STARTTLS otherwise
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass() } : undefined,
  });

  await transporter.sendMail({
    from: smtp.from || smtp.user,
    to: healthcheck.alertEmail,
    subject: email.subject,
    text: email.text,
    html: email.html,
  });

  logger.info("healthcheck", "alert email sent", {
    to: healthcheck.alertEmail,
    subject: email.subject,
  });
}

/** Ping the Healthchecks.io dead-man's-switch. No-op when unconfigured. */
export async function pingHealthchecks(): Promise<void> {
  const url = config.healthcheck.pingUrl;
  if (!url) return;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5_000);
  try {
    await fetch(url, { signal: ctrl.signal });
    logger.info("healthcheck", "healthchecks.io ping sent");
  } catch (err) {
    logger.warn("healthcheck", "healthchecks.io ping failed", { err: String(err) });
  } finally {
    clearTimeout(timer);
  }
}
