import fs from "fs";
import path from "path";

const LOG_DIR = path.resolve("logs");
const LOG_FILE = path.join(LOG_DIR, "app.log");

type Level = "info" | "warn" | "error";

interface LogEntry {
  ts: string;
  level: Level;
  service: string;
  message: string;
  meta?: unknown;
}

function format(entry: LogEntry): string {
  const meta = entry.meta ? " " + JSON.stringify(entry.meta) : "";
  return `[${entry.ts}] ${entry.level.toUpperCase()} [${entry.service}] ${entry.message}${meta}`;
}

function writeToFile(line: string): void {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch {
    // If file logging fails there is nothing left to do — just let it go
  }
}

// Optional DB logging — imported lazily so a missing DB client never breaks startup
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

  const line = format(entry);
  console.log(line);
  writeToFile(line);

  if (dbLogFn) {
    dbLogFn(entry).catch(() => {
      // DB log failed — already written to file, silently skip
    });
  }
}

export const logger = {
  info:  (service: string, message: string, meta?: unknown) => log("info",  service, message, meta),
  warn:  (service: string, message: string, meta?: unknown) => log("warn",  service, message, meta),
  error: (service: string, message: string, meta?: unknown) => log("error", service, message, meta),
};
