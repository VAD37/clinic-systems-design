import { config } from "./config";

export function requireTestDatabase(commandHint: string): string {
  const dbName = config.db.name;
  if (dbName !== "clinic_test") {
    console.error(`ABORT: DB_NAME=${dbName}. Run via: ${commandHint}`);
    process.exit(1);
  }

  return dbName;
}
