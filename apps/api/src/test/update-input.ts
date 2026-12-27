import { readFileSync } from "node:fs";

export const sourceFixture = {
  database: "llama-manager.db",
  schema: readFileSync(
    new URL("./fixtures/adoption-725a3854.sql", import.meta.url),
    "utf8",
  ),
  query: "SELECT instance_id FROM process_runs WHERE id='old-run'",
  expected: "old-instance",
  unsupported: "DROP TABLE model_cache",
  refusal: /missing model_cache/,
};
