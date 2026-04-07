/**
 * zalo-zbs-template.ts — Register, list, edit, and test-send ZBS templates.
 *
 * All template management APIs hit: https://business.openapi.zalo.me
 *
 * Run:
 *   cd backend && npx tsx src/scripts/zalo-zbs-template.ts --action=<action> [options]
 *
 * Actions:
 *   --action=register                                 Register all 3 templates
 *   --action=list                                     List all registered templates
 *   --action=status --id=<template_id>                Get template detail
 *   --action=edit   --id=<template_id>                Edit a rejected template
 *   --action=send   --phone=0900000000 --template=prescription   Test send
 */

import { readTemplates, writeTemplates } from "../shared/zalo/auth";
import { callZbsApi } from "../shared/zalo/client";
import { sendTemplate, normalizePhoneForZalo } from "../shared/zalo/send";
import { getPool } from "../db/client";
import type { ZaloRawResponse } from "../shared/zalo/errors";

// ── Template definitions ────────────────────────────────────────────────────

// ── Registered templates (match what's actually approved on Zalo) ───────────
// These definitions mirror the live templates — used for test-send sample data.
// Template IDs stored in .secrets/zalo-templates.json.

const TEMPLATES = {
  // ── Prescription delivery (3 variants by medicine count) ──────────────

  // prescription_table — 2-8 medicines, with table component
  // Columns: STT | Tên thuốc | SL | Cách dùng
  prescription_table: {
    template_name: "Đơn thuốc sau khám (bảng)",
    template_type: 1,
    tag: "2",
    params: [
      { name: "customer_name", type: 1, sample_value: "Nguyễn Văn A" },
      { name: "phone", type: 2, sample_value: "0900000000" },
      { name: "date", type: 11, sample_value: "07/04/2026" },
      // Table rows sent via template_data.table (2-8 items)
      // Each row: { stt, medicine_name, quantity, usage }
    ],
  },

  // prescription_short — 1 medicine only (below table minimum), paragraph format
  prescription_short: {
    template_name: "Đơn thuốc sau khám (đơn giản)",
    template_type: 1,
    tag: "2",
    params: [
      { name: "customer_name", type: 1, sample_value: "Nguyễn Văn A" },
      { name: "phone", type: 2, sample_value: "0900000000" },
      { name: "date", type: 11, sample_value: "07/04/2026" },
      { name: "medicine_text", type: 9, sample_value: "Meloxicam 7.5mg — 20 viên — 2 viên/ngày, sau ăn" },
    ],
  },

  // prescription_extra — overflow items 9+ when prescription has >8 medicines
  // Sent as second message after prescription_table (first 8)
  prescription_extra: {
    template_name: "Đơn thuốc tiếp theo",
    template_type: 1,
    tag: "2",
    params: [
      { name: "customer_name", type: 1, sample_value: "Nguyễn Văn A" },
      // Table rows for items 9+ (2-8 items)
      // Each row: { stt, medicine_name, quantity, usage }
    ],
  },

  // ── Appointment reminder ──────────────────────────────────────────────

  // 550633 — Nhắc lịch khám trước 1 ngày v2 (ENABLE)
  reminder: {
    template_name: "Nhắc lịch khám trước 1 ngày v2",
    template_type: 1,
    tag: "2",
    params: [
      { name: "customer_name", type: 1, sample_value: "Nguyễn Văn A" },
      { name: "phone", type: 2, sample_value: "0900000000" },
      { name: "booking_date", type: 11, sample_value: "08/04/2026" },
    ],
  },

  // ── Post-checkup follow-up ────────────────────────────────────────────

  // postCheckup — not yet registered (template/create API blocked by -1241)
  postCheckup: {
    template_name: "Theo dõi sau tái khám",
    template_type: 1,
    tag: "2",
    params: [
      { name: "customer_name", type: 1, sample_value: "Nguyễn Văn A" },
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
  const templates = await readTemplates();

  for (const [name, definition] of Object.entries(TEMPLATES)) {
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

    // Save to templates file
    templates[name as TemplateName] = templateId;
  }

  await writeTemplates(templates);
  console.log("\n  ✓ Template IDs saved to .secrets/zalo-templates.json");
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
  // For editing, user should modify the template definition above and re-run
  console.log(`\n── Editing template: ${templateId}`);
  console.log("  Edit the TEMPLATES object in this script, then re-run with --action=edit --id=<id>");
  console.log("  Only REJECT status templates can be edited.\n");

  // Find which template this ID belongs to
  const templates = await readTemplates();
  const name = (Object.entries(templates) as [TemplateName, string][])
    .find(([, id]) => id === templateId)?.[0];

  if (!name) {
    console.error(`  ✗ Template ID ${templateId} not found in .secrets/zalo-templates.json`);
    return;
  }

  const definition = TEMPLATES[name];
  console.log(`  Found template: ${name} (${definition.template_name})`);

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

  const templates = await readTemplates();
  const templateId = templates[templateName as TemplateName];
  if (!templateId) {
    console.error(`  ✗ No template ID for "${templateName}" in .secrets/zalo-templates.json`);
    console.error(`  Run --action=register first.`);
    return;
  }

  const definition = TEMPLATES[templateName as TemplateName];
  if (!definition) {
    console.error(`  ✗ Unknown template name: ${templateName}`);
    console.error(`  Available: ${Object.keys(TEMPLATES).join(", ")}`);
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

// ── Send prescription_table with 8 items ──────────────────────────────────

async function actionSendTable(phone: string): Promise<void> {
  console.log(`\n── Test send: prescription_table (8 items) → ${phone}\n`);

  const templates = await readTemplates();
  const templateId = templates["prescription_table" as TemplateName];
  if (!templateId) {
    console.error(`  ✗ No template ID for "prescription_table" in .secrets/zalo-templates.json`);
    console.error(`  Run --action=register first.`);
    return;
  }

  // Sample 8-item prescription
  const tableRows = [
    { stt: "1", medicine_name: "Meloxicam 7.5mg",       quantity: "20 viên",  usage: "1 viên/ngày, sau ăn" },
    { stt: "2", medicine_name: "Glucosamine 500mg",     quantity: "30 viên",  usage: "2 viên/ngày, sau ăn" },
    { stt: "3", medicine_name: "Pantoprazole 40mg",     quantity: "14 viên",  usage: "1 viên/ngày, trước ăn" },
    { stt: "4", medicine_name: "Calcium 500mg + D3",    quantity: "30 viên",  usage: "1 viên/ngày, sau ăn" },
    { stt: "5", medicine_name: "Methylprednisolone 4mg", quantity: "10 viên", usage: "1 viên/ngày, sau ăn" },
    { stt: "6", medicine_name: "Vitamin B1 B6 B12",     quantity: "20 viên",  usage: "1 viên/ngày, sau ăn" },
    { stt: "7", medicine_name: "Diclofenac 50mg",       quantity: "10 viên",  usage: "1 viên/ngày, sau ăn" },
    { stt: "8", medicine_name: "Colchicine 0.6mg",      quantity: "10 viên",  usage: "1 viên/ngày, sau ăn" },
  ];

  const templateData = {
    params: {
      customer_name: "Nguyễn Văn A",
      phone:         normalizePhoneForZalo(phone),
      date:          new Date().toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric" }),
    },
    table: tableRows,
  };

  console.log(`  Template ID: ${templateId}`);
  console.log(`  Payload:\n${JSON.stringify(templateData, null, 4)}`);

  try {
    const msgId = await sendTemplate(phone, templateId, templateData);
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
    console.log("Usage: --action=register|list|status|edit|send|send-table [options]");
    console.log("  --action=register                                         Register all templates");
    console.log("  --action=list                                             List all templates");
    console.log("  --action=status --id=<template_id>                        Template detail");
    console.log("  --action=edit   --id=<template_id>                        Edit rejected template");
    console.log("  --action=send   --phone=0900000000 --template=prescription  Test send");
    console.log("  --action=send-table --phone=0900000000                    Test prescription_table with 8 items");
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
      const template = parseArg(args, "template") ?? "prescription";
      await actionSend(phone, template);
      break;
    }
    case "send-table": {
      const phone = parseArg(args, "phone") ?? "0900000000";
      await actionSendTable(phone);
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
