/**
 * shared/notify-route.ts — Debug-only outbound recipient reroute.
 *
 * Pure (no config import — the override is passed as an arg) so it unit-tests in
 * isolation and every caller stays explicit about where the override comes from.
 *
 * Intent: in a DEBUG build (see config.app.buildMode) a cloned-prod DB may carry
 * real patient zaloId/phone values. To exercise the notification pipeline against
 * such data WITHOUT messaging a real patient, an override destination fully
 * REPLACES the recipient: if either override channel is set, the whole destination
 * becomes the override — and an unset override channel resolves to null, so that
 * channel is simply not sent. This guarantees a debug run can never leak a send to
 * a real recipient.
 *
 * INERT IN RELEASE: config.debug.* are all null in a release build (always the case
 * under NODE_ENV=production), so callers pass { zaloId: null, phone: null } and
 * routeRecipient() returns the original destination unchanged — zero behaviour
 * change in production.
 */

export interface RouteDest {
  zaloId?: string | null;
  phone?: string | null;
}

export interface RouteOverride {
  zaloId: string | null;
  phone: string | null;
}

export function routeRecipient(orig: RouteDest, override: RouteOverride): RouteDest {
  if (override.zaloId || override.phone) {
    return { zaloId: override.zaloId, phone: override.phone };
  }
  return orig;
}
