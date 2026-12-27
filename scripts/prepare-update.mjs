import { fileURLToPath } from "node:url";
import { prepareUpdate } from "../apps/api/dist/update/prepare.js";
import { readBuild } from "../apps/api/dist/update/release.js";

import { releaseHost } from "../apps/api/dist/update/release-host.js";
const root = fileURLToPath(new URL("../", import.meta.url));
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => controller.abort());
}

try {
  const [target, mode, ...extra] = process.argv.slice(2);
  if (!target || (mode !== undefined && mode !== "--offline") || extra.length)
    throw new Error(
      "Usage: node scripts/prepare-update.mjs <target SHA> [--offline]",
    );
  const { commit: from } = readBuild(root, releaseHost.app);
  const directory = await prepareUpdate({
    root,
    sourceRoot: process.env[releaseHost.installationVariable] || root,
    maintenance:
      process.env[releaseHost.installationVariable] &&
      process.env.UPDATE_LAUNCHER_SPACE
        ? JSON.parse(process.env.UPDATE_LAUNCHER_SPACE)
        : [],
    from,
    target,
    offline: mode === "--offline",
    signal: controller.signal,
    progress: (phase, step) => console.error(phase, step),
  });
  console.log(JSON.stringify({ directory, from, target }));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
