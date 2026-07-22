/**
 * shared/zalo/outbox-envelope.ts — pure builders that turn the params a producer
 * has already computed into a validated OutboxPayload (System 4).
 *
 * Lives in shared/zalo (NOT services/) so both producers — services/workflows and
 * the mini-app booking route — can build payloads without a services import cycle.
 * PURE: no DB, no network, no `services/` import. Just template-id lookup + string
 * coercion. The F2 delivery worker performs the actual Zalo send with
 * retry/backoff/dead-letter; this module only shapes the durable intent enqueued
 * in outbox_messages.
 *
 * ZBS/OA template params are strings on the wire, so every param value is coerced
 * to a string here. Any Date must already be formatted (DD/MM/YYYY) by the caller —
 * String(new Date()) would not be a valid ZBS type-11 DATE value.
 */

import { TEMPLATE_ID } from "./templates";
import type { OutboxPayload } from "../schema";

/** A registered template, keyed by the names in TEMPLATE_ID. */
export type TemplateType = keyof typeof TEMPLATE_ID;

/** The `template` variant of OutboxPayload — the only kind buildTemplatePayload emits. */
export type TemplateOutboxPayload = Extract<OutboxPayload, { kind: "template" }>;

/** The `oa_text` variant of OutboxPayload — free-text OA customer-service message. */
export type OaTextOutboxPayload = Extract<OutboxPayload, { kind: "oa_text" }>;

/**
 * Build a `template` OutboxPayload: resolve templateType → registered template id
 * and coerce every param value to a string. Pure — safe to unit-test with no DB.
 */
export function buildTemplatePayload(
  recipient: { phone: string | null; zaloId: string | null },
  templateType: TemplateType,
  params: Record<string, unknown>,
): TemplateOutboxPayload {
  const stringParams: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    // null/undefined → "" (never the literal "null"/"undefined"); everything else
    // stringified. Producers apply their own fallbacks upstream so values are
    // non-empty in practice; the worker dead-letters anything ZBS rejects.
    stringParams[k] = v === null || v === undefined ? "" : typeof v === "string" ? v : String(v);
  }
  return {
    kind: "template",
    recipient: { phone: recipient.phone, zaloId: recipient.zaloId },
    templateId: TEMPLATE_ID[templateType],
    params: stringParams,
  };
}

/**
 * Build an `oa_text` OutboxPayload — a free-text OA message (admin notify). Only
 * valid for a recipient with a zaloId (OA UID). Pure.
 */
export function buildOaTextPayload(zaloId: string, text: string): OaTextOutboxPayload {
  return { kind: "oa_text", recipient: { zaloId }, text };
}
