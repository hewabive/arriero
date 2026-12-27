import type Database from "better-sqlite3";

type InputPolicy = {
  app: string;
  legacy?: string;
  minimum: number;
  maximum: number;
  tables: Readonly<Record<string, readonly string[]>>;
  inspectRows?: (database: Database.Database) => string[] | void;
  inspectFiles?: (configDir: string) => void;
};

export function inspectFiles(policy: InputPolicy, configDir: string) {
  policy.inspectFiles?.(configDir);
}

export function sourceName(
  policy: InputPolicy,
  exists: (name: string) => boolean,
) {
  const current = policy.app + ".db";
  const legacy = policy.legacy && policy.legacy + ".db";
  const names = legacy ? [current, legacy] : [current];
  const present = names.filter(exists);
  if (present.length > 1) throw new Error("Ambiguous database names");
  const selected = present[0];
  for (const name of names) {
    if (
      name !== selected &&
      ["-wal", "-shm", "-journal"].some((suffix) => exists(name + suffix))
    )
      throw new Error("Unmatched SQLite sidecars for " + name);
  }
  return selected;
}

export function inspectInput(database: Database.Database, policy: InputPolicy) {
  const { user_version: version } = database
    .prepare("PRAGMA user_version")
    .get() as { user_version: number };
  if (
    !Number.isInteger(version) ||
    version < policy.minimum ||
    version > policy.maximum
  )
    throw new Error(
      "Unsupported " +
        policy.app +
        " database schema " +
        version +
        ". Expected " +
        policy.minimum +
        " through " +
        policy.maximum,
    );
  const table = database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
  );
  const columns = database.prepare("SELECT name FROM pragma_table_info(?)");
  for (const [name, required] of Object.entries(policy.tables)) {
    if (!table.get(name)) throw new Error("Database is missing " + name);
    const names = new Set(
      (columns.all(name) as { name: string }[]).map((entry) => entry.name),
    );
    for (const field of required) {
      if (names.has(field)) continue;
      throw new Error("Database is missing " + name + "." + field);
    }
  }
  const range = { minimum: policy.minimum, maximum: policy.maximum };
  const pending = policy.inspectRows?.(database);
  return { version, range, ...(pending ? { pending } : {}) };
}
