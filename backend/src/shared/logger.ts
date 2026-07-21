/**
 * shared/logger.ts — the single logging entrypoint for every service.
 *
 * File output is JSON-lines: exactly one JSON object per line, shaped
 *   { ts, level, service, msg, correlationId?, meta? }
 * so an operator can grep/join by correlationId and NocoDB can filter by severity
 * (via the ops_log DB sink — see shared/db/ops-log.ts). The field is `msg` (mapped
 * from the caller's `message`) to match the target LogEvent contract.
 *
 * Console output:
 *   - non-production: the legacy human-readable line (readable in `npm run dev`)
 *   - production:     the same JSON line as the file, so Docker's json-file driver
 *                     captures structured logs off-box.
 *
 * Rotation: before each append, if the live file exceeds LOG_MAX_BYTES we roll
 * app.log→.1, .1→.2, … dropping the oldest beyond LOG_KEEP_FILES. Trivial fs-based
 * (statSync + rename cycle), no dependency, and every step is wrapped so a rotation
 * error can never break logging.
 *
 * config↔logger note: this file imports `shared/config` to read isProd + rotation
 * sizes. That is safe — config imports only `shared/headless` (no logger), so there
 * is no import cycle. (If config ever imports logger, switch isProd back to a local
 * process.env.NODE_ENV read; that would be the one allowed process.env exception.)
 */

import fs from "fs";
import path from "path";
import { config } from "./config";

const LOG_DIR = path.resolve("logs");

type Level = "info" | "warn" | "error";

export interface LogEntry {
  ts: string;
  level: Level;
  service: string;
  message: string;
  meta?: unknown;
}

// ── Output target (rotation + file path) ────────────────────────────────────────
// Held in one place so tests can redirect writes to a temp dir instead of the real
// logs/ directory. Defaults come from config (env-tunable LOG_MAX_BYTES / LOG_KEEP_FILES).
interface LogTarget {
  file: string;
  maxBytes: number;
  keepFiles: number;
}

function defaultTarget(): LogTarget {
  return {
    file: path.join(LOG_DIR, "app.log"),
    maxBytes: config.logging.maxBytes,
    keepFiles: config.logging.keepFiles,
  };
}

let target: LogTarget = defaultTarget();

/**
 * Test-only seam: redirect file output (and shrink the rotation threshold) so unit
 * tests never touch the real logs/ dir. Pass null to restore production defaults.
 */
export function __setLogTargetForTests(t: Partial<LogTarget> | null): void {
  target = t === null ? defaultTarget() : { ...target, ...t };
}

// ── Formatting ──────────────────────────────────────────────────────────────────

/** Legacy human-readable line — console output in non-production. */
function formatHuman(entry: LogEntry): string {
  const meta = entry.meta ? " " + JSON.stringify(entry.meta) : "";
  return `[${entry.ts}] ${entry.level.toUpperCase()} [${entry.service}] ${entry.message}${meta}`;
}

/**
 * One JSON object per line: { ts, level, service, msg, correlationId?, meta? }.
 * `message` is renamed to `msg`. A string `correlationId` inside `meta` is hoisted
 * to the top level and stripped from the nested meta (so it is not duplicated);
 * `correlationId` and `meta` keys are omitted whenever absent/empty.
 */
export function formatJsonLine(entry: LogEntry): string {
  const line: {
    ts: string;
    level: Level;
    service: string;
    msg: string;
    correlationId?: string;
    meta?: unknown;
  } = {
    ts: entry.ts,
    level: entry.level,
    service: entry.service,
    msg: entry.message,
  };

  let meta = entry.meta;
  if (meta !== null && typeof meta === "object" && !Array.isArray(meta)) {
    const rec = meta as Record<string, unknown>;
    if (typeof rec["correlationId"] === "string") {
      line.correlationId = rec["correlationId"];
      const { correlationId: _hoisted, ...rest } = rec;
      meta = rest;
    }
  }

  const isEmptyObject =
    meta !== null && typeof meta === "object" && !Array.isArray(meta) && Object.keys(meta).length === 0;
  if (meta !== undefined && meta !== null && !isEmptyObject) {
    line.meta = meta;
  }

  return JSON.stringify(line);
}

// ── Rotation + file write ───────────────────────────────────────────────────────

/**
 * Size-based rotation. If `file` is at/over `maxBytes`, drop `file.<keepFiles>`,
 * shift each archive down (.n → .n+1), then rename the live file to `.1`. Every
 * step is guarded so a rotation failure can never break logging. Exported for tests.
 */
export function rotateLogs(file: string, maxBytes: number, keepFiles: number): void {
  try {
    const size = fs.statSync(file).size; // throws if the file does not exist yet
    if (size < maxBytes) return;

    // Drop the oldest archive so the cycle below has room.
    try {
      fs.rmSync(`${file}.${keepFiles}`, { force: true });
    } catch {
      /* ignore */
    }
    for (let i = keepFiles - 1; i >= 1; i--) {
      try {
        if (fs.existsSync(`${file}.${i}`)) fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`);
      } catch {
        /* ignore */
      }
    }
    try {
      fs.renameSync(file, `${file}.1`);
    } catch {
      /* ignore */
    }
  } catch {
    // statSync failed (no file yet) or any rotation error — never break logging.
  }
}

function writeToFile(line: string): void {
  try {
    fs.mkdirSync(path.dirname(target.file), { recursive: true });
    rotateLogs(target.file, target.maxBytes, target.keepFiles);
    fs.appendFileSync(target.file, line + "\n");
  } catch {
    // If file logging fails there is nothing left to do — just let it go.
  }
}

// ── Optional DB sink ─────────────────────────────────────────────────────────────
// Wired at each service entrypoint to shared/db/ops-log.ts. Kept as an injection
// seam so logger.ts never imports the DB layer (see AGENTS.md layering rules).
let dbLogFn: ((entry: LogEntry) => Promise<void>) | null = null;
export function setDbLogger(fn: (entry: LogEntry) => Promise<void>): void {
  dbLogFn = fn;
}

function log(level: Level, service: string, message: string, meta?: unknown): void {
  const entry: LogEntry = {
    ts: new Date().toISOString(),
    level,
    service,
    message,
    meta,
  };

  const jsonLine = formatJsonLine(entry);
  console.log(config.app.isProd ? jsonLine : formatHuman(entry));
  writeToFile(jsonLine);

  if (dbLogFn) {
    // Loop-safety: the sink must never throw back into the logger (it would recurse
    // if it logged its own failure). Guard both a synchronous throw and a rejected
    // promise here; the sink itself also swallows internally.
    try {
      dbLogFn(entry).catch(() => {
        // DB log failed — already written to file, silently skip.
      });
    } catch {
      // Sink threw synchronously — swallow; logging must not break a request.
    }
  }
}

export const logger = {
  info:  (service: string, message: string, meta?: unknown) => log("info",  service, message, meta),
  warn:  (service: string, message: string, meta?: unknown) => log("warn",  service, message, meta),
  error: (service: string, message: string, meta?: unknown) => log("error", service, message, meta),
};
