import {
  HelpSourcesSchema,
  configGitPortableFilePath,
  type HelpComponent,
  type HelpSettings,
  type EngineInstallationIdentity,
} from "@arriero/core";
import { join } from "node:path";

import { config } from "../config.js";
import { createJsonFileStore } from "../config-store/file-store.js";
import { assertComponentIdle } from "./lock.js";

const store = createJsonFileStore({
  id: "engine-help",
  path: join(config.configDir, configGitPortableFilePath("engine-help")),
  schema: HelpSourcesSchema,
  missing: () => ({}),
  portablePaths: false,
  cache: "process",
});

export function helpSettings(component: HelpComponent): HelpSettings {
  return (
    store.read()[component] ?? {
      origin: null,
      enabled: true,
      policy: "compatible",
      pins: [],
    }
  );
}

export function saveHelpSettings(
  component: HelpComponent,
  settings: HelpSettings,
) {
  assertComponentIdle(component);
  const next = HelpSourcesSchema.parse({
    ...store.read(),
    [component]: settings,
  });
  store.write(next);
  return helpSettings(component);
}

export function helpPin(
  settings: HelpSettings,
  identity: EngineInstallationIdentity,
) {
  const matches = settings.pins.filter(
    (pin) =>
      pin.distribution === identity.distribution &&
      ("version" in pin
        ? pin.version === identity.version
        : !!identity.commit &&
          identity.commit.length >= 7 &&
          pin.commit.startsWith(identity.commit)),
  );
  if (new Set(matches.map((pin) => pin.edition)).size > 1)
    throw new Error("Conflicting version and commit pins");
  return matches[0]?.edition ?? null;
}
