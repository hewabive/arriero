import { flagValue, hasFlag } from "./cli-flags.js";
import {
  generatedHelpDiff,
  getLlamaArgumentHelpSourceSync,
} from "./docs-source.js";
import { getEngineHelpSourceAdapter } from "./help-source-adapters.js";

async function runEngine(engineId: string) {
  const adapter = getEngineHelpSourceAdapter(engineId);
  if (hasFlag("--diff")) {
    console.log(await adapter.diff());
    return;
  }
  console.log(JSON.stringify(await adapter.sync(), null, 2));
}

async function runLlamaHelpBlock() {
  if (hasFlag("--diff")) {
    console.log(generatedHelpDiff());
    return;
  }
  console.log(JSON.stringify(getLlamaArgumentHelpSourceSync(), null, 2));
}

try {
  if (hasFlag("--write")) {
    throw new Error(
      "Bundled snapshots are read-only. Run publisher.py in the help repository for the selected engine version. See docs/ARGUMENT_HELP_WORKFLOW.md.",
    );
  }
  const engineId = flagValue("--engine");
  if (engineId) {
    await runEngine(engineId);
  } else {
    await runLlamaHelpBlock();
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
