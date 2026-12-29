import type {
  EngineArgumentDeclaration,
  EngineArgumentExtract,
} from "@arriero/core";
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";

import { canonicalJsonDigest } from "../utils/canonical-json.js";
import {
  argumentDocFiles,
  argumentDocsDirectory,
  argumentDocSlug,
  bundledLlamaArticle,
  parseArgumentDocFile,
} from "./docs.js";
import { registryEntryForName } from "./registry.js";
import { shorten } from "./help-source.js";

export type DocQualityIssue = {
  path: string;
  severity: "error" | "warning";
  message: string;
};

export type EngineDocCoverage = {
  engineId: string;
  documented: number;
  total: number;
};

export type EngineDocContext = {
  engineId: string;
  optionsByPrimaryName: Map<string, EngineArgumentDeclaration>;
  knownFlags: Set<string>;
};

const stalePatterns = [
  /Этот файл создан автоматически/i,
  /Для точного описания механики нужно проверить/i,
  /Что проверить агенту перед завершением/i,
  /Автоматически связанные аргументы/i,
  /\bTODO\b/i,
];

const requiredFrontmatter = [
  "schema",
  "primaryName",
  "title",
  "summary",
  "related",
];

const engineRequiredFrontmatter = [
  "schema",
  "engine",
  "primaryName",
  "title",
  "summary",
  "related",
];

const engineForbiddenFrontmatter = [
  "estimation",
  "valueType",
  "aliases",
  "allowedValues",
  "env",
];

function stringValue(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function isBlank(value: unknown) {
  if (value === undefined || value === null) {
    return true;
  }
  return typeof value === "string" ? value.trim().length === 0 : false;
}

function normalizeText(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function firstHelpSentence(help: string) {
  const normalized = normalizeText(help);
  return normalized.match(/^[\s\S]*?[.!?](?=\s|$)/)?.[0] ?? normalized;
}

const legacyDigests = {
  "llama.cpp":
    "f722948db97e99630f654af9c629c875bb5e6495f829c4c641d7899d7d571b50",
  sglang: "9a66187e13387a667f0381aa3090fb27efbd9fea247c8125eaeefe586cf57240",
  vllm: "6323832f93e8b4d1ba192b5d6658129be6d359c2446e7fa8bc167af1cb857b13",
};

export function lintLegacyHandover(
  engine: keyof typeof legacyDigests,
  directory: string,
  paths: string[],
): DocQualityIssue[] {
  const inputs = [...paths]
    .sort()
    .map((path) => [basename(path), readFileSync(path, "utf8")]);
  if (canonicalJsonDigest(inputs) === legacyDigests[engine]) return [];
  return [
    {
      path: directory,
      severity: "error",
      message: `The frozen ${engine} files read during self-update from e48a0b57 changed. Restore the original files and edit the publisher checkout. See docs/SELF_UPDATE.md.`,
    },
  ];
}

export function lintLlamaArgumentDoc(path: string): DocQualityIssue[] {
  const issues: DocQualityIssue[] = [];
  const raw = readFileSync(path, "utf8");
  const parsed = parseArgumentDocFile(
    dirname(path) === argumentDocsDirectory ? bundledLlamaArticle(raw) : raw,
  );

  for (const key of requiredFrontmatter) {
    if (!(key in parsed.frontmatter)) {
      issues.push({
        path,
        severity: "error",
        message: `missing frontmatter field: ${key}`,
      });
    }
  }

  const summary = stringValue(parsed.frontmatter.summary);
  const primaryName = stringValue(parsed.frontmatter.primaryName);
  for (const key of Object.keys(parsed.frontmatter)) {
    if (!requiredFrontmatter.includes(key)) {
      issues.push({
        path,
        severity: "error",
        message: `unexpected frontmatter field: ${key}`,
      });
    }
  }
  if (
    registryEntryForName(primaryName)?.option.primaryName !== primaryName ||
    basename(path) !== `${argumentDocSlug(primaryName)}.md`
  ) {
    issues.push({
      path,
      severity: "error",
      message: `expected canonical registry name and matching filename: ${primaryName}`,
    });
  }
  if (
    parsed.frontmatter.schema !== 1 ||
    !Array.isArray(parsed.frontmatter.related)
  ) {
    issues.push({
      path,
      severity: "error",
      message: "expected schema 1 and a related array",
    });
  }

  if (
    !summary ||
    /чернов(ая|ой|ое)\s+инженерн/i.test(summary) ||
    /создан[а-я\s]+автоматически/i.test(summary)
  ) {
    issues.push({
      path,
      severity: "warning",
      message: "summary is empty or still reads like a draft",
    });
  }

  for (const pattern of stalePatterns) {
    if (pattern.test(raw)) {
      issues.push({
        path,
        severity: "error",
        message: `stale generated text matched ${pattern}`,
      });
    }
  }

  return issues;
}

export function engineDocContext(
  engineId: string,
  extract: EngineArgumentExtract,
): EngineDocContext {
  return {
    engineId,
    optionsByPrimaryName: new Map(
      extract.options.map((option) => [option.flags[0]!, option]),
    ),
    knownFlags: new Set(extract.options.flatMap((option) => option.flags)),
  };
}

export function lintEngineArgumentDoc(
  path: string,
  context: EngineDocContext,
): DocQualityIssue[] {
  const issues: DocQualityIssue[] = [];
  const raw = readFileSync(path, "utf8");
  const parsed = parseArgumentDocFile(raw);
  const error = (message: string) =>
    issues.push({ path, severity: "error", message });

  for (const key of engineRequiredFrontmatter) {
    if (!(key in parsed.frontmatter)) {
      error(`missing frontmatter field: ${key}`);
      continue;
    }
    if (isBlank(parsed.frontmatter[key])) {
      error(`empty frontmatter field: ${key}`);
    }
  }

  for (const key of engineForbiddenFrontmatter) {
    if (key in parsed.frontmatter) {
      error(`unsupported frontmatter field: ${key}`);
    }
  }

  const engine = stringValue(parsed.frontmatter.engine);
  if (engine && engine !== context.engineId) {
    error(`engine mismatch: expected ${context.engineId}, found ${engine}`);
  }

  const primaryName = stringValue(parsed.frontmatter.primaryName);
  const option = context.optionsByPrimaryName.get(primaryName);

  if (primaryName && !option) {
    error(
      `unknown argument: ${primaryName} is not declared in the ${context.engineId} extract`,
    );
  }

  if (primaryName) {
    const expectedFile = `${argumentDocSlug(primaryName)}.md`;
    if (basename(path) !== expectedFile) {
      error(`file name does not match primaryName: expected ${expectedFile}`);
    }
  }

  if (option) {
    const expectedGroup = option.group ?? "";
    const declaredGroup = stringValue(parsed.frontmatter.group);
    if (declaredGroup !== expectedGroup) {
      error(
        `group mismatch: expected ${expectedGroup || "(none)"}, found ${declaredGroup || "(none)"}`,
      );
    }
  }

  const related = parsed.frontmatter.related;
  if ("related" in parsed.frontmatter && !Array.isArray(related)) {
    error("related must be a list of flags");
  }
  if (Array.isArray(related)) {
    for (const entry of related) {
      const flag = stringValue(entry);
      if (!flag) {
        error("related contains an empty entry");
        continue;
      }
      if (!context.knownFlags.has(flag)) {
        error(
          `unknown related flag: ${flag} is not declared in the ${context.engineId} extract`,
        );
        continue;
      }
      if (option?.flags.includes(flag)) {
        error(`related must not list the argument itself: ${flag}`);
      }
    }
  }

  for (const pattern of stalePatterns) {
    if (pattern.test(raw)) {
      error(`stale generated text matched ${pattern}`);
    }
  }

  const sentence = option ? firstHelpSentence(option.help) : "";
  if (sentence && !normalizeText(raw).includes(sentence)) {
    issues.push({
      path,
      severity: "warning",
      message: `upstream help is not quoted in the doc: ${shorten(sentence, 80)}`,
    });
  }

  return issues;
}
