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
  adopted TEXT
);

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
  error TEXT,
  scanned_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS llama_argument_catalogs (
  binary_path TEXT PRIMARY KEY NOT NULL,
  binary_size TEXT NOT NULL,
  binary_mtime_ms TEXT NOT NULL,
  binary_modified_at TEXT NOT NULL,
  help_hash TEXT NOT NULL,
  options_json TEXT NOT NULL,
  generated_at TEXT NOT NULL
);

INSERT INTO process_runs (id, instance_id, status, started_at, log_path)
VALUES ('old-run', 'old-instance', 'stopped', '2026-01-01', 'old.log');
