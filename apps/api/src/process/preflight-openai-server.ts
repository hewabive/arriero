import type { Instance, ProcessPreflightIssue } from "@arriero/core";
import { accessSync, constants, statSync } from "node:fs";

import {
  configuredPaths,
  definitionFor,
  definitionProblem,
} from "../instances/engine-definitions.js";
import { issue } from "./preflight-shared.js";

function requireReadable(
  path: string,
  options: { directoryAllowed: boolean },
): void {
  const stat = statSync(path);
  const directory = options.directoryAllowed && stat.isDirectory();
  if (!directory && !stat.isFile())
    throw new Error(
      options.directoryAllowed
        ? "Expected a regular file or directory"
        : "Not a regular file",
    );
  accessSync(path, constants.R_OK | (directory ? constants.X_OK : 0));
}

export function validateOpenAiServerPreflight(
  instance: Instance,
  issues: ProcessPreflightIssue[],
) {
  const problem = definitionProblem(instance);
  if (problem) {
    issue(issues, "error", "engineConfig", problem);
    return;
  }
  const { assets, model } = configuredPaths(instance);
  for (const { role, path } of assets) {
    try {
      requireReadable(path, { directoryAllowed: true });
    } catch (error) {
      issue(
        issues,
        "error",
        "engineConfig.assets." + role,
        `Cannot read engine input ${path}: ${(error as Error).message}`,
      );
    }
  }
  const source = definitionFor(instance.engineConfig)?.model.source;
  if (model && source === "config-file") {
    try {
      requireReadable(model, { directoryAllowed: false });
    } catch (error) {
      issue(
        issues,
        "error",
        "engineConfig.model",
        `Cannot read engine configuration ${model}: ${(error as Error).message}`,
      );
    }
  }
}
