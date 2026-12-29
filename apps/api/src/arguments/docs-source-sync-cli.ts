import { LLAMA_CPP_SOURCE_ID } from "@arriero/core";
import { flagValue, hasFlag } from "./cli-flags.js";
import {
  generatedHelpDiff,
  getLlamaHelpSourceReport,
  getLlamaArgumentHelpSourceSync,
} from "./docs-source.js";

try {
  if (hasFlag("--write")) {
    throw new Error(
      "Bundled snapshots are read-only. Run publisher.py in the help repository for the selected engine version. See docs/ARGUMENT_HELP_WORKFLOW.md.",
    );
  }
  const engineId = flagValue("--engine");
  if (engineId === "vllm" || engineId === "sglang")
    throw new Error(
      "Use publisher.py inventory and prepare in the help repository to compare Python engine releases.",
    );
  if (engineId && engineId !== LLAMA_CPP_SOURCE_ID)
    throw new Error(`Unknown source repository: ${engineId}`);
  if (hasFlag("--diff")) console.log(generatedHelpDiff());
  else
    console.log(
      JSON.stringify(
        engineId
          ? await getLlamaHelpSourceReport()
          : getLlamaArgumentHelpSourceSync(),
        null,
        2,
      ),
    );
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
