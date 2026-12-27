import { logger } from "../logger.js";
import { migrations } from "./registry.js";
import type { Migration } from "./types.js";

export function runMigrations(ordered: readonly Migration[] = migrations) {
  const applied: string[] = [];
  for (const migration of ordered) {
    try {
      if (migration.isApplied()) {
        continue;
      }
      migration.apply();
      if (!migration.isApplied())
        throw new Error("Migration postcondition failed");
      applied.push(migration.id);
    } catch (error) {
      logger.error(
        { error, migration: migration.id },
        "data migration failed, further migrations and updates blocked until restart",
      );
      return { applied, confirmed: false };
    }
  }
  return { applied, confirmed: true };
}
