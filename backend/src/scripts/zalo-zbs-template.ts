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

import { config } from "../shared/config";
import { getAccessToken, readTemplates, writeTemplates } from "../shared/zalo/auth";
import { sendTemplate, normalizePhoneForZalo } from "../shared/zalo/send";
import { getPool } from "../db/client";

// ── Template definitions ────────────────────────────────────────────────────

const TEMPLATES = {
  prescription: {
    template_name: "Thông báo đơn thuốc",
    template_type: 1,
    tag: "2",
    layout: {
      body: {
        components: [
          { TITLE: { value: "Đơn thuốc <prescription_code>" } },
          { PARAGRAPH: { value: "Xin chào <patient_name>! Đây là danh sách thuốc theo đơn khám của bạn." } },
          {
            TABLE: {
              rows: [
                { title: "Đơn thuốc", value: "<prescription_code>" },
                { title: "Ngày tái khám", value: "<next_exam_date>" },
              ],
            },
          },
          { PARAGRAPH: { value: "<medicine_list>" } },
        ],
      },
      footer: {
        components: [
          { BUTTONS: { items: [{ type: 2, title: "Gọi phòng khám", content: "0968945045" }] } },
        ],
      },
    },
    params: [
      { name: "patient_name", type: 1, sample_value: "Nguyễn Văn A" },
      { name: "prescription_code", type: 4, sample_value: "DT070426001" },
      { name: "next_exam_date", type: 11, sample_value: "15/04/2026" },
      { name: "medicine_list", type: 9, sample_value: "Paracetamol 500mg: 2 viên/ngày" },
    ],
  },

  reminder: {
    template_name: "Nhắc nhở tái khám",
    template_type: 1,
    tag: "2",
    layout: {
      body: {
        components: [
          { TITLE: { value: "Nhắc nhở tái khám" } },
          {
            PARAGRAPH: {
              value: "Xin chào <patient_name>! Nhắc nhở: ngày mai (<exam_date>) là ngày tái khám của bạn. Phòng khám mở cửa từ 7:30 – 11:30 và 13:30 – 17:30.",
            },
          },
        ],
      },
      footer: {
        components: [
          { BUTTONS: { items: [{ type: 2, title: "Gọi phòng khám", content: "0968945045" }] } },
        ],
      },
    },
    params: [
      { name: "patient_name", type: 1, sample_value: "Nguyễn Văn A" },
      { name: "exam_date", type: 11, sample_value: "15/04/2026" },
    ],
  },

  postCheckup: {
    template_name: "Theo dõi sau tái khám",
    template_type: 1,
    tag: "2",
    layout: {
      body: {
        components: [
          { TITLE: { value: "Theo dõi sau tái khám" } },
          {
            PARAGRAPH: {
              value: "Xin chào <patient_name>! Sau lần tái khám vừa rồi, bạn có cảm thấy khỏe hơn không? Vui lòng cho chúng tôi biết tình trạng sức khỏe của bạn.",
            },
          },
        ],
      },
      footer: {
        components: [
          { BUTTONS: { items: [{ type: 2, title: "Gọi phòng khám", content: "0968945045" }] } },
        ],
      },
    },
    params: [
      { name: "patient_name", type: 1, sample_value: "Nguyễn Văn A" },
    ],
  },
} as const;

type TemplateName = keyof typeof TEMPLATES;

// ── ZBS API helper ──────────────────────────────────────────────────────────

interface ZbsResponse {
  error:   number;
  message: string;
  data?:   Record<string, unknown>;
}

async function callZbs(method: string, path: string, body?: unknown): Promise<ZbsResponse> {
  const token = await getAccessToken();
  const url = `${config.zalo.zbsApiBase}${path}`;

  const res = await fetch(url, {
    method,
    headers: {
      "access_token": token,
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const text = await res.text();
  try {
    return JSON.parse(text) as ZbsResponse;
  } catch {
    throw new Error(`Non-JSON response from ${url}: ${text.slice(0, 200)}`);
  }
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
  const res = await callZbs("GET", "/template/list");

  if (res.error !== 0) {
    console.error(`  ✗ Failed: ${res.message} (error ${res.error})`);
    return;
  }

  const templates = (res.data?.templates ?? res.data?.data) as Array<Record<string, unknown>> | undefined;
  if (!templates?.length) {
    console.log("  No templates found.");
    return;
  }

  for (const t of templates) {
    console.log(`  ID: ${t.template_id}  Name: ${t.template_name}  Status: ${t.status}  Quality: ${t.quality ?? "N/A"}`);
  }
}

async function actionStatus(templateId: string): Promise<void> {
  console.log(`\n── Template detail: ${templateId}\n`);
  const res = await callZbs("GET", `/template/detail?template_id=${templateId}`);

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
    console.log("  --action=register                            Register all templates");
    console.log("  --action=list                                List all templates");
    console.log("  --action=status --id=<template_id>           Template detail");
    console.log("  --action=edit   --id=<template_id>           Edit rejected template");
    console.log("  --action=send   --phone=0900000000 --template=prescription  Test send");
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
