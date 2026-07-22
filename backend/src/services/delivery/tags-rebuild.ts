/**
 * services/delivery/tags-rebuild.ts — rebuild the derived `clients.tags` cache (F5).
 *
 * `clients.tags` is documented as a DERIVED CACHE of patient_workflows status
 * (schema.sql §2) with the source of truth being patient_workflow_events. Nothing
 * populates it from events today — db-sync/clients.ts explicitly NEVER touches tags.
 * This module fills that gap with a deterministic, rebuildable derivation plus a daily
 * job (`cron-tags-rebuild`, registered in scheduler.ts). Because the tags are a
 * non-authoritative cache with no current consumer, the whole value proposition is:
 * running the rebuild twice on the same DB state yields byte-identical tags.
 *
 * Determinism contract (see `deriveTags`): the output is a pure function of the input
 * multiset of {eventType, status} pairs — sorted, deduped, and independent of input
 * array order. No clock, no random, no positional dependence.
 */

import { query } from "../../db/client";
import { logger } from "../../shared/logger";
import type { WorkflowEventStatus } from "../../shared/schema";

const SVC = "cron-tags-rebuild";

/**
 * One event of the newest prescription cycle, reduced to just the two fields that
 * drive the tag vocabulary. Deliberately carries NO timestamp: recency WITHIN a cycle
 * is structural (the stage progression below), not clock-based — which is what lets
 * `deriveTags` stay order-independent.
 */
export interface CycleEventState {
  eventType: string;
  status:    WorkflowEventStatus;
}

/**
 * Stage progression within a single prescription cycle. Index = progression order, so
 * the highest-ranked stage present is the cycle's "furthest-progressed" / "newest" event.
 * There is exactly one event per (cycle, event_type) — the UNIQUE constraint on
 * patient_workflow_events — so ranking by stage is a well-defined total order and needs
 * no timestamps. Unknown event types rank 0 (below every known stage).
 */
const STAGE_ORDER: readonly string[] = [
  "prescription_delivery",
  "return_reminder",
  "post_checkup",
];

function stageRank(eventType: string): number {
  const i = STAGE_ORDER.indexOf(eventType);
  return i === -1 ? 0 : i + 1;
}

/**
 * Derive the tag set for one client from the events of their NEWEST prescription cycle.
 * Pure + deterministic: the result is sorted, deduped, and identical for any permutation
 * of the same input (a rebuildable cache must be idempotent). Empty input → [].
 *
 * Vocabulary (from the plan):
 *   - `cycle:active`   — the cycle has a pending/running event.
 *   - `cycle:complete` — the cycle's post_checkup is done.
 *   - `stage:<type>`   — the furthest-progressed done stage in the cycle.
 *   - `send:failed`    — any event in the cycle is failed.
 *   - `muted`          — the cycle's newest (furthest-stage) event is skipped.
 */
export function deriveTags(newestCycleEvents: CycleEventState[]): string[] {
  if (newestCycleEvents.length === 0) return [];

  const tags = new Set<string>();

  // cycle:active — any pending/running event in the cycle.
  if (newestCycleEvents.some((e) => e.status === "pending" || e.status === "running")) {
    tags.add("cycle:active");
  }

  // cycle:complete — the post_checkup stage reached done.
  if (newestCycleEvents.some((e) => e.eventType === "post_checkup" && e.status === "done")) {
    tags.add("cycle:complete");
  }

  // stage:<type> — the furthest-progressed done stage among the known stages.
  let furthestDone: { rank: number; type: string } | null = null;
  for (const e of newestCycleEvents) {
    if (e.status !== "done") continue;
    const rank = stageRank(e.eventType);
    if (rank === 0) continue; // event type outside the known progression — no stage tag
    if (furthestDone === null || rank > furthestDone.rank) {
      furthestDone = { rank, type: e.eventType };
    }
  }
  if (furthestDone !== null) tags.add(`stage:${furthestDone.type}`);

  // send:failed — any failed event in the cycle.
  if (newestCycleEvents.some((e) => e.status === "failed")) {
    tags.add("send:failed");
  }

  // muted — the cycle's NEWEST event is skipped. "Newest" is structural (highest stage
  // rank; total order via eventType then status), so this is order-independent.
  const newest = newestCycleEvents.reduce((best, cur) => {
    const rb = stageRank(best.eventType);
    const rc = stageRank(cur.eventType);
    if (rc !== rb) return rc > rb ? cur : best;
    if (cur.eventType !== best.eventType) return cur.eventType > best.eventType ? cur : best;
    return cur.status > best.status ? cur : best;
  });
  if (newest.status === "skipped") tags.add("muted");

  return [...tags].sort();
}

/** One aggregated row of a client's newest prescription cycle, as returned by the scan. */
interface NewestCycleRow {
  client_id:  string;
  event_type: string;
  status:     WorkflowEventStatus;
}

/**
 * Rebuild `clients.tags` for every client that has at least one workflow event.
 *
 * The scan resolves, per client, the NEWEST prescription cycle (the prescription_code
 * whose events have the greatest MAX(created_at); ties broken by prescription_code so the
 * choice is deterministic) and returns that cycle's {event_type, status} rows. Each
 * client's rows are folded into a CycleEventState[], `deriveTags` computes the array, and a
 * single `UPDATE clients SET tags = $2, updated_at = now() WHERE id = $1` writes it. The
 * TEXT[] column is written directly from the JS string[] (node-postgres serializes it).
 *
 * Clients with no workflow events keep their existing tags (default '{}') — this cache has
 * no consumer, so a minimal, event-driven rebuild is sufficient and stays deterministic.
 */
export async function rebuildAllClientTags(): Promise<{ updated: number }> {
  const res = await query<NewestCycleRow>(
    `WITH client_cycle AS (
       SELECT pw.patient_id AS client_id,
              pwe.prescription_code,
              pwe.event_type,
              pwe.status,
              pwe.created_at
         FROM patient_workflows pw
         JOIN patient_workflow_events pwe ON pwe.workflow_id = pw.id
     ),
     cycle_rank AS (
       SELECT client_id,
              prescription_code,
              MAX(created_at) AS cycle_at
         FROM client_cycle
        GROUP BY client_id, prescription_code
     ),
     newest AS (
       SELECT DISTINCT ON (client_id) client_id, prescription_code
         FROM cycle_rank
        ORDER BY client_id, cycle_at DESC, prescription_code DESC
     )
     SELECT n.client_id,
            cc.event_type,
            cc.status
       FROM newest n
       JOIN client_cycle cc
         ON cc.client_id        = n.client_id
        AND cc.prescription_code = n.prescription_code
      ORDER BY n.client_id`,
    [],
  );

  // Fold the flat rows into per-client CycleEventState[] (row order is irrelevant —
  // deriveTags is order-independent, so grouping needs no sort).
  const byClient = new Map<string, CycleEventState[]>();
  for (const row of res.rows) {
    const events = byClient.get(row.client_id) ?? [];
    events.push({ eventType: row.event_type, status: row.status });
    byClient.set(row.client_id, events);
  }

  let updated = 0;
  for (const [clientId, events] of byClient) {
    const tags = deriveTags(events);
    const upd = await query(
      `UPDATE clients SET tags = $2, updated_at = now() WHERE id = $1`,
      [clientId, tags],
    );
    updated += upd.rowCount ?? 0;
  }

  logger.info(SVC, "client tags rebuild complete", { clients: byClient.size, updated });
  return { updated };
}
