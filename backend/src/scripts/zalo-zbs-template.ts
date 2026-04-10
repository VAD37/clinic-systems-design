/**
 * zalo-zbs-template.ts — Register, list, edit, and test-send ZBS templates.
 *
 * All template management APIs hit: https://business.openapi.zalo.me
 *
 * Run:
 *   cd backend && npx tsx src/scripts/zalo-zbs-template.ts --action=<action> [options]
 *
 * Actions:
 *   --action=register                                               Register unregistered templates
 *   --action=list                                                   List all registered templates
 *   --action=status --id=<template_id>                              Get template detail
 *   --action=edit   --id=<template_id>                              Edit a rejected template
 *   --action=send   --phone=0900000000 --template=examConfirm       Test send
 */

import { TEMPLATE_ID }                         from "../shared/zalo/templates";
import { callZbsApi }                          from "../shared/zalo/client";
import { sendTemplate } from "../shared/zalo/send";
import { getPool }                             from "../db/client";
import type { ZaloRawResponse }                from "../shared/zalo/errors";

// ── Template definitions ────────────────────────────────────────────────────

// Sample data for test-sends and template registration.
// Keys must match TEMPLATE_ID keys in shared/zalo/templates.ts.

const TEMPLATES = {
  // ── Prescription delivery notification ───────────────────────────────
  // ZBS template 563442 — "Thông Báo Sau Khám" (registered)
  examConfirm: {
    template_name: "Thông Báo Sau Khám",
    template_type: 1,
    tag: "2",
    params: [
      { name: "customer_name", type: 1,  sample_value: "Nguyễn Văn A" },
      { name: "id",            type: 9,  sample_value: "DT123456" },
      { name: "doctor_name",   type: 1,  sample_value: "Bác sĩ Nguyễn" },
      { name: "next_date",     type: 11, sample_value: "15/04/2026" },
    ],
  },

  // ── Appointment reminder ──────────────────────────────────────────────
  // ZBS template 550633 — "Nhắc lịch khám trước 1 ngày v2" (not yet registered)
  appointmentReminder: {
    template_name: "Nhắc lịch khám trước 1 ngày v2",
    template_type: 1,
    tag: "2",
    params: [
      { name: "customer_name",   type: 1,  sample_value: "Nguyễn Văn A" },
      { name: "booking_date",    type: 11, sample_value: "08/04/2026" },
      { name: "booking_time",    type: 9,  sample_value: "08:30" },
      { name: "confirmation_id", type: 9,  sample_value: "1" },
    ],
  },

  // ── Post-checkup follow-up ────────────────────────────────────────────
  // ZBS template 563759 — "Chăm Sóc & Thăm Hỏi Sức Khỏe" (registered)
  postCheckup: {
    template_name: "Theo dõi sau tái khám",
    template_type: 1,
    tag: "2",
    params: [
      { name: "customer_name", type: 1,  sample_value: "Nguyễn Văn A" },
      { name: "doctor_name",   type: 1,  sample_value: "Bác sĩ Nguyễn" },
      { name: "next_date",     type: 11, sample_value: "15/04/2026" },
      { name: "date",          type: 11, sample_value: "12/04/2026" },
      { name: "id",            type: 9,  sample_value: "DT123456" },
    ],
  },

  // ── Schedule confirmation (mini app bookings) ─────────────────────────
  // ZBS template 565519 — "Xác nhận đặt lịch hẹn khám" (registered)
  scheduleConfirm: {
    template_name: "Xác nhận đặt lịch hẹn khám",
    template_type: 1,
    tag: "2",
    params: [
      { name: "customer_name",   type: 1,  sample_value: "Nguyễn Văn A" },
      { name: "booking_date",    type: 11, sample_value: "08/04/2026" },
      { name: "booking_time",    type: 9,  sample_value: "08:30" },
      { name: "confirmation_id", type: 9,  sample_value: "1" },
    ],
  },
} as const;

type TemplateName = keyof typeof TEMPLATES;

// ── ZBS API helper (uses shared client with appsecret_proof) ────────────────

async function callZbs(method: "GET" | "POST", path: string, body?: unknown): Promise<ZaloRawResponse> {
  if (method === "GET") {
    return callZbsApi(path, { method: "GET" });
  }
  return callZbsApi(path, { body });
}

// ── Actions ─────────────────────────────────────────────────────────────────

async function actionRegister(): Promise<void> {
  console.log("\n── Registering ZBS templates...\n");

  for (const [name, definition] of Object.entries(TEMPLATES) as [TemplateName, (typeof TEMPLATES)[TemplateName]][]) {
    const existingId = TEMPLATE_ID[name];
    if (existingId) {
      console.log(`  ✓ Skipping: ${name} (already registered: ${existingId})`);
      continue;
    }

    console.log(`  Registering: ${definition.template_name} (${name})`);
    const res = await callZbs("POST", "/template/create", {
      ...definition,
      tracking_id: `clinic_register_${name}_${Date.now()}`,
    });

    if (res.error !== 0) {
      console.error(`  ✗ Failed: ${res.message} (error ${res.error})`);
      continue;
    }

    const templateId = String(res.data?.template_id ?? "");
    console.log(`  ✓ Registered: template_id=${templateId}`);
    console.log(`    Status: ${res.data?.status ?? "PENDING_REVIEW"}`);
    if (res.data?.preview_url) console.log(`    Preview: ${res.data.preview_url}`);
    if (res.data?.price_sdt) console.log(`    Price SĐT: ${res.data.price_sdt}`);
    if (res.data?.price_uid) console.log(`    Price UID: ${res.data.price_uid}`);
    console.log(`    → Update TEMPLATE_ID.${name} in backend/src/shared/zalo/templates.ts to: "${templateId}"`);
  }
}

async function actionList(): Promise<void> {
  console.log("\n── Listing all ZBS templates...\n");
  const res = await callZbsApi("/template/all", {
    method: "GET",
    params: { offset: "0", limit: "100" },
  });

  if (res.error !== 0) {
    console.error(`  ✗ Failed: ${res.message} (error ${res.error})`);
    return;
  }

  const templates = res.data as unknown as Array<Record<string, unknown>> | undefined;
  if (!templates?.length) {
    console.log("  No templates found.");
    return;
  }

  for (const t of templates) {
    console.log(`  ID: ${t.templateId}  Name: ${t.templateName}  Status: ${t.status}  Quality: ${t.templateQuality ?? "N/A"}`);
  }
}

async function actionStatus(templateId: string): Promise<void> {
  console.log(`\n── Template detail: ${templateId}\n`);
  const res = await callZbsApi("/template/info/v2", {
    method: "GET",
    params: { template_id: templateId },
  });

  if (res.error !== 0) {
    console.error(`  ✗ Failed: ${res.message} (error ${res.error})`);
    return;
  }

  console.log(JSON.stringify(res.data, null, 2));
}

async function actionEdit(templateId: string): Promise<void> {
  console.log(`\n── Editing template: ${templateId}`);

  // Find which template this ID belongs to
  const entry = (Object.entries(TEMPLATE_ID) as [TemplateName, string][])
    .find(([, id]) => id === templateId);

  if (!entry) {
    console.error(`  ✗ Template ID ${templateId} not found in TEMPLATE_ID (src/shared/zalo/templates.ts)`);
    return;
  }

  const [name] = entry;
  const definition = TEMPLATES[name];
  console.log(`  Found template: ${name} (${definition.template_name})`);
  console.log("  Modify the TEMPLATES definition in this script, then re-run.");
  console.log("  Only REJECT status templates can be edited.\n");

  const res = await callZbs("POST", "/template/edit", {
    template_id: templateId,
    ...definition,
    tracking_id: `clinic_edit_${name}_${Date.now()}`,
  });

  if (res.error !== 0) {
    console.error(`  ✗ Failed: ${res.message} (error ${res.error})`);
    return;
  }

  console.log(`  ✓ Template edited and resubmitted for review`);
}

async function actionSend(phone: string, templateName: string): Promise<void> {
  console.log(`\n── Test send: ${templateName} → ${phone}\n`);

  const definition = TEMPLATES[templateName as TemplateName];
  if (!definition) {
    console.error(`  ✗ Unknown template name: ${templateName}`);
    console.error(`  Available: ${Object.keys(TEMPLATES).join(", ")}`);
    return;
  }

  const templateId = TEMPLATE_ID[templateName as TemplateName];
  if (!templateId) {
    console.error(`  ✗ No template ID for "${templateName}" — not yet registered.`);
    console.error(`  Run --action=register first, then update TEMPLATE_ID in shared/zalo/templates.ts.`);
    return;
  }

  // Build sample params from definition
  const params: Record<string, string> = {};
  for (const p of definition.params) {
    params[p.name] = p.sample_value;
  }

  console.log(`  Template: ${definition.template_name} (id=${templateId})`);
  console.log(`  Params:   ${JSON.stringify(params)}`);

  try {
    const msgId = await sendTemplate(phone, templateId, params);
    console.log(`  ✓ Sent! msg_id=${msgId}`);
  } catch (err) {
    console.error(`  ✗ Send failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ── CLI entry ───────────────────────────────────────────────────────────────

function parseArg(args: string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = args.find((a) => a.startsWith(prefix));
  return found?.slice(prefix.length);
}

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  const action = parseArg(args, "action");

  if (!action) {
    console.log("Usage: --action=register|list|status|edit|send [options]");
    console.log("  --action=register                                                 Register unregistered templates");
    console.log("  --action=list                                                     List all templates");
    console.log("  --action=status --id=<template_id>                                Template detail");
    console.log("  --action=edit   --id=<template_id>                                Edit rejected template");
    console.log(`  --action=send   --phone=0900000000 --template=examConfirm          Test send`);
    console.log(`  Available templates: ${Object.keys(TEMPLATES).join(", ")}`);
    process.exit(0);
  }

  switch (action) {
    case "register":
      await actionRegister();
      break;
    case "list":
      await actionList();
      break;
    case "status": {
      const id = parseArg(args, "id");
      if (!id) { console.error("Missing --id=<template_id>"); process.exit(1); }
      await actionStatus(id);
      break;
    }
    case "edit": {
      const id = parseArg(args, "id");
      if (!id) { console.error("Missing --id=<template_id>"); process.exit(1); }
      await actionEdit(id);
      break;
    }
    case "send": {
      const phone = parseArg(args, "phone") ?? "0900000000";
      const template = parseArg(args, "template") ?? "examConfirm";
      await actionSend(phone, template);
      break;
    }
    default:
      console.error(`Unknown action: ${action}`);
      process.exit(1);
  }

  console.log("");
  await getPool().end();
}

run().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
