/**
 * activity.ts — the dashboard activity feed over HTTP (no browser).
 *
 * This is the every-5-min heartbeat. vietmis returns an HTML fragment from
 * POST /ajaxh.axd (action=activity&t=N); we parse it with cheerio into typed
 * ActivityItem rows. Replaces the in-browser DOMParser path in
 * vietmis-crawler/activities.ts — same output shape, zero Chromium.
 *
 * Fragment shape (confirmed live):
 *   <ul><li class="item">
 *     <div class="t"><div class="code">DT…</div>
 *       <div class="name">NAME (#BN…)<div>- diagnosis</div></div></div>
 *     <div class="f"><div class="date">…</div>…<div class="status">Bs. …</div></div>
 *   </li>…</ul>
 */

import { load } from "cheerio";
import type { ActivityItem } from "../vietmis-crawler/activities";
import { httpPostForm, type HttpContext } from "./http-client";

/** Activity tab: 1 = Đơn thuốc, 2 = Phiếu CĐ CLS, 3 = Hóa đơn. */
export type ActivityTab = 1 | 2 | 3;

/** Pure parser: activity HTML fragment → typed items. Empty feed → []. */
export function parseActivityHtml(html: string): ActivityItem[] {
  const $ = load(html);
  const items: ActivityItem[] = [];

  $("li.item").each((_i, li) => {
    const $li = $(li);
    const code = $li.find(".code").first().text().trim();
    const $name = $li.find(".name").first();
    // First text node of .name is "NAME (#BN…)"; the nested <div> is the diagnosis.
    const nameRaw = $name.contents().first().text().trim();
    const m = nameRaw.match(/^(.+?)\s*\(#(BN\S+)\)$/);

    items.push({
      code,
      patientName: m ? m[1].trim() : nameRaw,
      patientId: m ? m[2] : "",
      diagnosis: $name.find("div").first().text().trim().replace(/^-\s*/, ""),
      date: $li.find(".date").first().text().trim(),
      doctor: $li.find(".status").first().text().trim(),
    });
  });

  return items;
}

/** Fetch the activity feed for a tab (default 1 = prescriptions). */
export async function fetchActivities(ctx: HttpContext, tab: ActivityTab = 1): Promise<ActivityItem[]> {
  const html = await httpPostForm(ctx, "/ajaxh.axd", `action=activity&t=${tab}`);
  return parseActivityHtml(html);
}
