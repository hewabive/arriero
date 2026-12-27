import { maintenanceLaunch, reportMigration } from "./managed.js";

if (!maintenanceLaunch)
  throw new Error("Maintenance requires the release launcher");
const { updateBoot } = await import("../config.js");
const { migrate, sqlite } = await import("../db/index.js");
const { ensureConfigScaffold } = await import("../proxy/config-files.js");
const { initConfigStores, resetAllConfigStores } =
  await import("../config-store/registry.js");
const { runMigrations } = await import("../migrations/index.js");
const { normalizeConfigFiles } = await import("../config-normalize.js");

migrate();
ensureConfigScaffold();
if (initConfigStores().length)
  throw new Error("Quarantined configuration during migration");
if (!runMigrations().confirmed) throw new Error("Migration failed");
normalizeConfigFiles(true);
resetAllConfigStores();
if (initConfigStores().length)
  throw new Error("Invalid configuration after migration");
if (sqlite.pragma("quick_check", { simple: true }) !== "ok")
  throw new Error("SQLite check failed after migration");
sqlite.close();
updateBoot.confirm();
reportMigration(
  updateBoot.bootId,
  updateBoot.release.leave,
  updateBoot.release.ships,
);
