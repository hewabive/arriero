import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sql } from "drizzle-orm";
import { existsSync, renameSync } from "node:fs";
import { resolve } from "node:path";

import { config } from "../config.js";
import * as schema from "./schema.js";

const databasePath = resolve(config.dataDir, "arriero.db");
const legacyDatabasePath = resolve(config.dataDir, "llama-manager.db");
if (!existsSync(databasePath) && existsSync(legacyDatabasePath)) {
  renameSync(legacyDatabasePath, databasePath);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(`${legacyDatabasePath}${suffix}`)) {
      renameSync(`${legacyDatabasePath}${suffix}`, `${databasePath}${suffix}`);
    }
  }
}

export const sqlite = new Database(databasePath);
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("foreign_keys = ON");

export const db = drizzle(sqlite, { schema });

function ensureColumn(
  table: string,
  column: string,
  definition: string,
): boolean {
  const columns = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  if (columns.some((entry) => entry.name === column)) {
    return false;
  }
  sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}

export function migrate() {
  db.run(sql`
    CREATE TABLE IF NOT EXISTS process_runs (
      id TEXT PRIMARY KEY NOT NULL,
      instance_id TEXT NOT NULL,
      pid TEXT,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      stopped_at TEXT,
      exit_code TEXT,
      log_path TEXT NOT NULL,
      raw_log_path TEXT,
      launch_snapshot TEXT,
      shutdown_tree TEXT,
      adopted TEXT,
      stop_reason TEXT
    )
  `);
  ensureColumn("process_runs", "launch_snapshot", "TEXT");
  ensureColumn("process_runs", "shutdown_tree", "TEXT");
  ensureColumn("process_runs", "adopted", "TEXT");
  ensureColumn("process_runs", "stop_reason", "TEXT");
  db.run(
    sql`CREATE INDEX IF NOT EXISTS process_runs_instance_started ON process_runs (instance_id, started_at)`,
  );

  db.run(sql`
    CREATE TABLE IF NOT EXISTS webapp_runs (
      id TEXT PRIMARY KEY NOT NULL,
      webapp_id TEXT NOT NULL,
      pid TEXT,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      stopped_at TEXT,
      exit_code TEXT,
      log_path TEXT NOT NULL,
      raw_log_path TEXT,
      launch_snapshot TEXT,
      adopted TEXT,
      stop_reason TEXT
    )
  `);
  db.run(
    sql`CREATE INDEX IF NOT EXISTS webapp_runs_webapp_started ON webapp_runs (webapp_id, started_at)`,
  );

  db.run(sql`
    CREATE TABLE IF NOT EXISTS model_cache (
      path TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      directory TEXT NOT NULL,
      size_bytes TEXT NOT NULL,
      modified_at TEXT NOT NULL,
      is_mmproj TEXT NOT NULL,
      mmproj_paths_json TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      parser_version INTEGER NOT NULL DEFAULT 0,
      raw_json TEXT,
      raw_version INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      scanned_at TEXT NOT NULL
    )
  `);
  ensureColumn("model_cache", "parser_version", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("model_cache", "raw_json", "TEXT");
  ensureColumn("model_cache", "raw_version", "INTEGER NOT NULL DEFAULT 0");

  db.run(sql`
    CREATE TABLE IF NOT EXISTS safetensors_cache (
      path TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      directory TEXT NOT NULL,
      size_bytes TEXT NOT NULL,
      modified_at TEXT NOT NULL,
      weight_files_json TEXT NOT NULL,
      missing_shards_json TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      parser_version INTEGER NOT NULL DEFAULT 0,
      raw_json TEXT,
      raw_version INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      scanned_at TEXT NOT NULL
    )
  `);

  db.run(sql`
    CREATE TABLE IF NOT EXISTS llama_argument_catalogs (
      binary_path TEXT PRIMARY KEY NOT NULL,
      binary_size TEXT NOT NULL,
      binary_mtime_ms TEXT NOT NULL,
      runtime_fingerprint TEXT,
      binary_modified_at TEXT NOT NULL,
      help_hash TEXT NOT NULL,
      options_json TEXT NOT NULL,
      generated_at TEXT NOT NULL,
      parser_id TEXT NOT NULL DEFAULT 'llama-help'
    )
  `);
  ensureColumn("llama_argument_catalogs", "runtime_fingerprint", "TEXT");
  ensureColumn(
    "llama_argument_catalogs",
    "parser_id",
    "TEXT NOT NULL DEFAULT 'llama-help'",
  );

  db.run(sql`
    CREATE TABLE IF NOT EXISTS proxy_request_traces (
      id TEXT PRIMARY KEY NOT NULL,
      at TEXT NOT NULL,
      protocol TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      model_id TEXT NOT NULL,
      source_id TEXT,
      source_name TEXT,
      target_id TEXT,
      target_name TEXT,
      status INTEGER NOT NULL,
      ok INTEGER NOT NULL,
      error_code TEXT,
      cache TEXT,
      resumed INTEGER NOT NULL,
      stream INTEGER,
      translated INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      file_kinds TEXT NOT NULL DEFAULT '[]',
      trace_json TEXT NOT NULL
    )
  `);
  const addedTraceNameColumns = [
    ensureColumn("proxy_request_traces", "source_name", "TEXT"),
    ensureColumn("proxy_request_traces", "target_name", "TEXT"),
  ].some(Boolean);
  if (addedTraceNameColumns) {
    db.run(sql`
      UPDATE proxy_request_traces SET
        source_name = json_extract(trace_json, '$.sourceName'),
        target_name = json_extract(trace_json, '$.targetName')
    `);
  }
  if (
    ensureColumn(
      "proxy_request_traces",
      "file_kinds",
      "TEXT NOT NULL DEFAULT '[]'",
    )
  ) {
    db.run(sql`
      UPDATE proxy_request_traces SET file_kinds = (
        SELECT json_group_array(DISTINCT json_extract(file.value, '$.kind'))
        FROM json_each(proxy_request_traces.trace_json, '$.files') AS file
      )
      WHERE json_valid(trace_json)
    `);
  }
  db.run(
    sql`CREATE INDEX IF NOT EXISTS proxy_request_traces_at ON proxy_request_traces (at)`,
  );
  db.run(
    sql`CREATE INDEX IF NOT EXISTS proxy_request_traces_model_at ON proxy_request_traces (model_id, at)`,
  );
  db.run(
    sql`CREATE INDEX IF NOT EXISTS proxy_request_traces_source_at ON proxy_request_traces (source_id, at)`,
  );
  db.run(
    sql`CREATE INDEX IF NOT EXISTS proxy_request_traces_target_at ON proxy_request_traces (target_id, at)`,
  );

  db.run(sql`
    CREATE TABLE IF NOT EXISTS system_metrics_history (
      "window" TEXT NOT NULL,
      bucket_at INTEGER NOT NULL,
      sample_json TEXT NOT NULL,
      PRIMARY KEY ("window", bucket_at)
    )
  `);

  db.run(sql`
    CREATE TABLE IF NOT EXISTS proxy_response_cache (
      key TEXT PRIMARY KEY NOT NULL,
      model_id TEXT NOT NULL,
      status INTEGER NOT NULL,
      content_type TEXT NOT NULL,
      is_sse INTEGER NOT NULL,
      body TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      last_access_at INTEGER NOT NULL,
      hit_count INTEGER NOT NULL DEFAULT 0
    )
  `);
  db.run(
    sql`CREATE INDEX IF NOT EXISTS proxy_response_cache_lru ON proxy_response_cache (last_access_at)`,
  );

  db.run(sql`
    CREATE TABLE IF NOT EXISTS memory_assessments (
      id TEXT PRIMARY KEY NOT NULL,
      instance_id TEXT,
      receipt_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  db.run(
    sql`CREATE UNIQUE INDEX IF NOT EXISTS memory_assessments_instance ON memory_assessments (instance_id) WHERE instance_id IS NOT NULL`,
  );

  db.run(sql`
    CREATE TABLE IF NOT EXISTS benchmark_runs (
      id TEXT PRIMARY KEY NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      finished_at TEXT,
      instance_id TEXT NOT NULL,
      label TEXT,
      scenario_json TEXT NOT NULL,
      snapshot_json TEXT,
      warnings_json TEXT NOT NULL,
      summary_json TEXT,
      error TEXT
    )
  `);
  db.run(
    sql`CREATE INDEX IF NOT EXISTS benchmark_runs_created ON benchmark_runs (created_at)`,
  );

  db.run(sql`
    CREATE TABLE IF NOT EXISTS workload_records (
      trace_id TEXT PRIMARY KEY NOT NULL,
      at TEXT NOT NULL,
      end_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      source_id TEXT,
      source_name TEXT,
      model_id TEXT NOT NULL,
      target_id TEXT,
      target_name TEXT,
      protocol TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      outcome TEXT NOT NULL,
      issue TEXT,
      capture_path TEXT,
      message_count INTEGER,
      chain_key TEXT,
      session_id TEXT NOT NULL,
      parent_trace_id TEXT,
      shared_messages INTEGER,
      client_session_id TEXT,
      prompt_tokens INTEGER,
      cache_read_tokens INTEGER,
      completion_tokens INTEGER,
      ttft_ms INTEGER,
      think_time_ms INTEGER,
      cache_loss_tokens INTEGER,
      response_reuse_tokens INTEGER,
      normalization_version INTEGER NOT NULL
    )
  `);
  db.run(
    sql`CREATE INDEX IF NOT EXISTS workload_records_chain ON workload_records (source_id, model_id, chain_key)`,
  );
  db.run(
    sql`CREATE INDEX IF NOT EXISTS workload_records_at ON workload_records (at)`,
  );
  db.run(
    sql`CREATE INDEX IF NOT EXISTS workload_records_session ON workload_records (session_id, at)`,
  );
  db.run(
    sql`CREATE INDEX IF NOT EXISTS workload_records_duration ON workload_records (duration_ms)`,
  );

  db.run(sql`
    CREATE TABLE IF NOT EXISTS workload_index_state (
      id INTEGER PRIMARY KEY NOT NULL,
      normalization_version INTEGER NOT NULL,
      last_pass_at TEXT,
      last_pass_indexed INTEGER NOT NULL
    )
  `);

  db.run(sql`DROP TABLE IF EXISTS llama_argument_help_overrides`);
}
