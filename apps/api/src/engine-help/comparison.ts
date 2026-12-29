import {
  LLAMA_HELP_COMPARISON_METHOD as method,
  HelpComparisonSchema,
  discoverHelpEdition,
  proposeHelpEdition,
  type ArgumentCatalog,
  type ArgumentOption,
  type EngineInstallationIdentity,
  type HelpComparison,
  type HelpComparisonRequest,
  type HelpEdition,
  type HelpSettings,
} from "@arriero/core";
import { isDeepStrictEqual } from "node:util";

import {
  getArgumentCatalogAsync,
  getCurrentCachedCatalog,
} from "../arguments/catalog.js";
import { recordedBuildHelp } from "../engine-installation/identity.js";
import { readLlamaHelpEvidence } from "../engine-installation/llama-help.js";
import { getLlamaSourceSettings } from "../llama/source-repository.js";
import { logger } from "../logger.js";
import { canonicalJsonDigest } from "../utils/canonical-json.js";
import type { EditionContent } from "./editions.js";

function optionFields(option: ArgumentOption) {
  return {
    aliases: [...option.names].sort(),
    valueHint: option.valueHint,
    help: option.help.replace(/\s+/g, " ").trim(),
    default: option.defaultValue,
    choices: [...option.allowedValues].sort(),
    env: [...option.env].sort(),
  };
}

export function compareLlamaOptions(
  reference: ArgumentOption[],
  catalog: ArgumentCatalog,
): HelpComparison["cli"] {
  if (
    catalog.source.kind !== "help" ||
    (catalog.cache.stale && !catalog.cache.refreshed) ||
    !/^[0-9a-f]{64}$/.test(catalog.source.hash)
  )
    return null;
  const rows = reference.filter((o) => o.primaryName.startsWith("-"));
  const actual = catalog.options.filter(
    (o) =>
      o.compatibility.presentInBinary &&
      o.compatibility.binaryPrimaryName &&
      o.compatibility.binaryNames.length,
  );
  if (!rows.length || !actual.length) return null;
  const observed = new Map<string, ArgumentOption[]>();
  for (const option of actual) {
    for (const name of option.compatibility.binaryNames)
      observed.set(name, [...(observed.get(name) ?? []), option]);
  }
  const used = new Set<ArgumentOption>();
  const absent: string[] = [];
  const changed: { name: string; fields: string[] }[] = [];
  let matched = 0;
  for (const row of rows) {
    const matches = new Set(
      row.names.flatMap((name) => observed.get(name) ?? []),
    );
    const [match] = matches;
    if (!match) {
      absent.push(row.primaryName);
      continue;
    }
    if (matches.size !== 1 || used.has(match)) {
      changed.push({ name: row.primaryName, fields: ["ambiguous alias"] });
      continue;
    }
    used.add(match);
    const expected = optionFields(row);
    const found = optionFields({
      ...match,
      names: match.compatibility.binaryNames,
    });
    const fields = (Object.keys(expected) as (keyof typeof expected)[]).filter(
      (key) => !isDeepStrictEqual(expected[key], found[key]),
    );
    if (fields.length) changed.push({ name: row.primaryName, fields });
    else matched++;
  }
  const added = actual
    .filter((o) => !used.has(o))
    .map((o) => o.compatibility.binaryPrimaryName!);
  return { catalogHash: catalog.source.hash, matched, added, absent, changed };
}

export function localReference(
  identity: EngineInstallationIdentity,
  edition: HelpEdition,
  settings: HelpSettings,
  pin: string | null,
) {
  const { reason } = discoverHelpEdition(
    identity,
    [edition],
    pin,
    settings.policy,
  );
  return (
    (reason === "earlier" || reason === "base") &&
    edition.manifest.target.commit === edition.manifest.sourceCommit
  );
}

function approvalId(
  identity: EngineInstallationIdentity,
  edition: string,
  catalogHash: string,
) {
  return canonicalJsonDigest({ method, identity, edition, catalogHash });
}

export function currentApproval(
  identity: EngineInstallationIdentity,
  edition: string,
  catalog?: ArgumentCatalog,
) {
  const cached = getCurrentCachedCatalog(identity.entrypoint);
  if (
    !cached ||
    cached.parserId !== "llama-help" ||
    cached.runtimeFingerprint !== identity.fingerprint ||
    !/^[a-f0-9]{64}$/.test(cached.helpHash) ||
    (catalog &&
      (catalog.source.kind !== "help" ||
        cached.helpHash !== catalog.source.hash))
  )
    return null;
  return approvalId(identity, edition, cached.helpHash);
}

export async function compareInstallation(
  request: HelpComparisonRequest,
  identity: EngineInstallationIdentity,
  content: EditionContent,
  allowReuse: boolean,
): Promise<HelpComparison> {
  const recorded = recordedBuildHelp(identity);
  const evidence =
    recorded ??
    (identity.commit && !identity.dirty
      ? await readLlamaHelpEvidence(
          getLlamaSourceSettings().repoPath,
          identity.commit,
        )
      : null);
  const sameBlock = evidence
    ? evidence.sourceHash === content.manifest.sourceHash
    : null;
  let cli: HelpComparison["cli"] = null;
  try {
    const catalog = await getArgumentCatalogAsync(identity.entrypoint, {
      parserId: "llama-help",
      refresh: true,
    });
    cli = compareLlamaOptions(content.options, catalog);
  } catch (err) {
    logger.warn(
      { err, path: identity.entrypoint },
      "Could not compare installed llama-server help",
    );
  }
  const approval =
    allowReuse &&
    sameBlock &&
    evidence?.missingRows === 0 &&
    cli &&
    cli.matched > 0 &&
    !cli.absent.length &&
    !cli.added.length &&
    !cli.changed.length
      ? approvalId(identity, content.id, cli.catalogHash)
      : null;
  return HelpComparisonSchema.parse({
    ...request,
    method,
    checkedAt: new Date().toISOString(),
    coverage: proposeHelpEdition(identity, [content]).reason,
    source: recorded ? "build" : evidence ? "git" : null,
    evidence,
    sameBlock,
    cli,
    approval,
  });
}
