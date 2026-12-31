import { resolve } from "node:path";

const file = process.argv[2];
if (!file || process.argv.length !== 3) {
  throw new Error("Usage: engine:qualify <qualification.json>");
}
process.env.LOG_LEVEL = "silent";
await import("../test/setup-env.js");
const { actionErrorProxyMessage } =
  await import("../process/managed-lifecycle.js");
const { supervisor } = await import("../process/supervisor.js");
supervisor.on("event", ({ message }) => console.error(message));
const { qualify, shutdown } = await import("./run.js");
const abort = new AbortController();
process.once("SIGINT", () => abort.abort());
process.once("SIGTERM", () => abort.abort());
try {
  const report = await qualify(resolve(file), abort.signal);
  console.log(JSON.stringify(report, null, 2));
  if (
    !report.shutdownVerified ||
    Object.values(report.checks).some((check) => !check.ok)
  )
    process.exitCode = 1;
} catch (error) {
  console.error(actionErrorProxyMessage(error));
  process.exitCode = 1;
} finally {
  await shutdown();
}
