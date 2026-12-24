// The metadata in .sqlx that queries are checked against as they compile: `pnpm sqlx` writes it
// again, and tools/check-rust.mjs compares it with what the queries give now.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
export const prepared = join(root, ".sqlx");

/** The names of the metadata files in `dir`. */
export const queryFiles = (dir) => readdirSync(dir).filter((name) => /^query-.*\.json$/.test(name)).sort();

/** Runs cargo and returns what it wrote, if that is to be read. */
function cargo(args, env = process.env, read = false) {
  const result = spawnSync("cargo", args, {
    cwd: root,
    env,
    encoding: "utf8",
    stdio: read ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  if (result.error) throw result.error;
  return result;
}

/**
 * Compiles the workspace as `args` say, every query checked against a database made of the
 * migrations; returns the directory the metadata of all of them is then in.
 */
export function describeQueries(args) {
  const metadata = cargo(["metadata", "--no-deps", "--format-version=1"], process.env, true);
  if (metadata.status !== 0) process.exit(1);
  // Both in this checkout's target: checkouts sharing a CARGO_TARGET_DIR check at the same time.
  const database = join(root, "target", "sqlx.db");
  const generated = join(root, "target", "sqlx-check");
  rmSync(generated, { recursive: true, force: true });
  mkdirSync(generated, { recursive: true });
  for (const part of ["", "-wal", "-shm"]) rmSync(database + part, { force: true });
  const db = new DatabaseSync(database);
  const migrations = join(root, "crates", "db", "migrations");
  for (const file of readdirSync(migrations).sort()) db.exec(readFileSync(join(migrations, file), "utf8"));
  db.close();

  // Like SQLx CLI, touch target roots so even an unchanged project expands every query macro.
  // Stable Rust does not track the environment read by these macros for incremental compilation.
  const now = new Date();
  const targets = JSON.parse(metadata.stdout).packages.flatMap((p) => p.targets.map((t) => t.src_path));
  const sources = new Map(targets.map((source) => [source, statSync(source).mtime]));
  // Ctrl+C stops cargo alone, so that the times below are put back all the same.
  process.on("SIGINT", () => {});
  for (const source of sources.keys()) utimesSync(source, now, now);
  const compiled = cargo(args, {
    ...process.env,
    SQLX_OFFLINE: "false",
    SQLX_OFFLINE_DIR: generated,
    DATABASE_URL: "sqlite:target/sqlx.db",
  });
  // As they were, unless edited meanwhile: the next build would otherwise compile them all again.
  for (const [source, mtime] of sources)
    if (statSync(source).mtimeMs === now.getTime()) utimesSync(source, mtime, mtime);
  if (compiled.status !== 0) process.exit(1);
  return generated;
}

if (import.meta.main) {
  const generated = describeQueries(["check", "--workspace", "--all-targets"]);
  rmSync(prepared, { recursive: true, force: true });
  mkdirSync(prepared);
  for (const name of queryFiles(generated)) cpSync(join(generated, name), join(prepared, name));
  console.log(`已写好 ${queryFiles(prepared).length} 个查询元数据文件`);
}
