/**
 * services/delivery/debug-deliver.ts — SINGLE debug send-reroute gate.
 *
 * All patient + admin notif funnel through outbox delivery worker → one guard here
 * covers whole outbound surface. Purpose: debug build (stack on cloned-prod DB w/ REAL
 * patient zaloId/phone) cant msg real recipient:
 *   - RELEASE        → passthrough; real deliver() unchanged.
 *   - DEBUG send off → NO network. Log send, return synthetic id → worker marks row
 *                      'sent' (no retry).
 *   - DEBUG send on  → send goes out but DEST REPLACED by override (NOTIFY_OVERRIDE_*).
 *                      Reaches override only.
 *   - DEBUG send on, no usable override for payload kind → log-only (never fall back to
 *                      real recipient).
 *
 * SAFETY invariants:
 *   - Never touch DB row. outbox_messages always persists ORIGINAL recipient (producers
 *     enqueue real patient); override applied only here, in-flight, to value handed net.
 *   - Gate reads config.app.isDebugBuild (explicit build toggle), not "is override set".
 *     Under NODE_ENV=production build always release AND assertNoDebugEnvInProd already
 *     refused boot if any debug var present.
 *
 * Pure/injectable: makeDebugDeliver wraps inner SendFn → worker stays DB-only, this
 * unit-testable w/o DB or network.
 */

import { logger } from "../../shared/logger";
import type { OutboxPayload } from "../../shared/schema";
import type { SendFn } from "./deliver";

const SVC = "delivery:debug";

/** Override dest a debug build reroutes sends to (from config.debug). */
export interface DebugOverride {
  zaloId: string | null;
  phone: string | null;
}

/** Debug-gate inputs, sourced from config at worker (see optsFromConfig callers). */
export interface DebugDeliverOpts {
  isDebugBuild: boolean;
  sendEnabled: boolean;
  override: DebugOverride;
}

/**
 * Replace payload recipient w/ override dest → fresh payload (never mutate input).
 * null when override cant target payload kind: oa_text (admin OA free-text) needs OA
 * uid → phone-only override = no safe target. template accepts whatever override carries
 * (downstream send picks OA-uid vs ZBS-phone from rewritten recipient).
 */
export function applyDebugRoute(payload: OutboxPayload, override: DebugOverride): OutboxPayload | null {
  if (payload.kind === "oa_text") {
    if (!override.zaloId) return null;
    return { kind: "oa_text", recipient: { zaloId: override.zaloId }, text: payload.text };
  }
  return {
    kind: "template",
    recipient: { phone: override.phone, zaloId: override.zaloId },
    templateId: payload.templateId,
    params: payload.params,
  };
}

/**
 * Wrap inner SendFn w/ debug send-reroute gate. Release build = passthrough. Debug
 * build = log-and-skip (no network) OR reroute dest to override before delegate — real
 * recipient unreachable every debug branch. Synthetic id on log-skip → worker
 * decideOutcome treats row 'sent' (marked sent, no retry, no re-drive); outbox row keeps
 * original recipient regardless.
 */
export function makeDebugDeliver(inner: SendFn, opts: DebugDeliverOpts): SendFn {
  if (!opts.isDebugBuild) return inner;

  return async (payload, dedupKey) => {
    if (!opts.sendEnabled) {
      logger.info(SVC, "[DEBUG] skip send — DEBUG_ZALO_SEND off, logged not sent", {
        dedup_key: dedupKey,
        kind: payload.kind,
      });
      return `debug:skip:${dedupKey}`;
    }

    if (!opts.override.zaloId && !opts.override.phone) {
      logger.warn(SVC, "[DEBUG] skip send — send on but no override cfg, never hit real recipient", {
        dedup_key: dedupKey,
        kind: payload.kind,
      });
      return `debug:skip-no-override:${dedupKey}`;
    }

    const routed = applyDebugRoute(payload, opts.override);
    if (routed === null) {
      logger.warn(SVC, "[DEBUG] skip send — override cant target payload kind, no safe recipient", {
        dedup_key: dedupKey,
        kind: payload.kind,
      });
      return `debug:skip-no-target:${dedupKey}`;
    }

    logger.info(SVC, "[DEBUG] reroute send → override dest", { dedup_key: dedupKey, kind: payload.kind });
    return inner(routed, dedupKey);
  };
}
