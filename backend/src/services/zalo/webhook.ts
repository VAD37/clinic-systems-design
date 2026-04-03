import type { Express, Request, Response } from "express";
import { runService } from "../../shared/runner";
import { crawlerDebug } from "../vietmis-crawler";
import { runWorkflowForPrescription, runPendingPostCheckups } from "../workflows/run-workflow";

/**
 * Commands the admin can send via Zalo chat.
 * Format: /command [args]
 *
 * /crawl debug                  — open headed browser for manual inspection
 * /workflow post-exam run       — run all due post_checkup events (same as cron)
 * /workflow post-exam run DT123456 — manually trigger workflow for a specific prescription
 * TODO: /crawl export, /crawl search (not yet implemented)
 */
const COMMANDS: Record<string, (args: string) => Promise<void>> = {
  "crawl debug": () => crawlerDebug(),
  "workflow post-exam run": async (args: string) => {
    const prescriptionCode = args.trim();
    if (prescriptionCode) {
      await runWorkflowForPrescription(prescriptionCode);
    } else {
      await runPendingPostCheckups({ enabled: true });
    }
  },
};

export function registerZaloWebhook(app: Express): void {
  // Zalo OA verifies the webhook with a GET request
  app.get("/webhook/zalo", (req: Request, res: Response) => {
    res.send(req.query["hub.challenge"] ?? "ok");
  });

  app.post("/webhook/zalo", (req: Request, res: Response) => {
    const event = req.body;
    handleEvent(event).catch(() => {
      // handleEvent never throws — this is just a safety net
    });
    // Respond immediately so Zalo does not retry
    res.json({ status: "received" });
  });
}

async function handleEvent(event: Record<string, unknown>): Promise<void> {
  const eventName = event?.event_name as string | undefined;

  if (eventName === "user_send_text") {
    const message = (event?.message as Record<string, unknown>)?.text as string | undefined;
    if (message) await handleCommand(message.trim());
  }

  // TODO: handle other event types (follow, unfollow, payment, etc.)
}

async function handleCommand(text: string): Promise<void> {
  if (!text.startsWith("/")) return;

  const withoutSlash = text.slice(1);                        // "crawl export" or "crawl search Nguyen"
  const matched = Object.keys(COMMANDS).find((cmd) => withoutSlash.startsWith(cmd));

  if (!matched) return;

  const args = withoutSlash.slice(matched.length).trim();    // everything after the command keyword
  const fn = COMMANDS[matched];

  await runService(`zalo→${matched}`, () => fn(args));
}
