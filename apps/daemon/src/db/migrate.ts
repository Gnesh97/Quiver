import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveMigrationsDir(): string {
  const local = path.join(__dirname, "migrations");
  if (fs.existsSync(local)) return local;
  // Support running compiled JS where .sql files live in src/db/migrations
  return path.resolve(__dirname, "../../src/db/migrations");
}

export function runMigrations(db: Database.Database): void {
  const currentVersion = Number(db.pragma("user_version", { simple: true }));
  const dir = resolveMigrationsDir();
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort();

  for (const file of files) {
    const version = Number(file.split("_")[0]);
    if (version <= currentVersion) continue;
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    const apply = db.transaction(() => {
      db.exec(sql);
      db.pragma(`user_version = ${version}`);
    });
    apply();
  }
}
