import { runLauncher } from "./release-launcher.mjs";
await runLauncher({
  url: import.meta.url,
  app: "arriero",
  prefix: "ARRIERO_",
  legacyPrefix: "LLAMA_MANAGER_",
  auxiliary: "runtime",
  buildInfo: true,
  extraAssets: ["packages/anthropic-openai-bridge/dist", "content"],
});
