export const inputPolicy = {
  app: "arriero",
  legacy: "llama-manager",
  minimum: 0,
  maximum: 0,
  tables: {
    process_runs: ["id", "instance_id", "status", "started_at"],
    model_cache: ["path", "name", "metadata_json"],
  },
} as const;
