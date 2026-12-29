import {
  LLAMA_HELP_COMPARISON_METHOD,
  type LlamaHelpEvidence,
} from "@arriero/core";
import { createHash } from "node:crypto";

import {
  extractGeneratedHelpBlock,
  hashHelpBlock,
  helpBlockFlagRows,
  phantomHelpRows,
} from "../arguments/generated-help.js";
import { isExactGitRepository, runGit } from "../git/process.js";
import { logger } from "../logger.js";

export async function readLlamaHelpEvidence(
  repo: string,
  prefix: string,
): Promise<LlamaHelpEvidence | null> {
  if (!/^[a-f0-9]{7,40}$/.test(prefix) || !(await isExactGitRepository(repo)))
    return null;
  const git = async (...args: string[]) => {
    const chunks: Buffer[] = [];
    await runGit(repo, ["--no-replace-objects", ...args], {
      localObjectsOnly: true,
      timeoutMs: 3000,
      onStdoutBytes: (data) => chunks.push(data),
    });
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
  };
  try {
    const commit = (await git("rev-parse", "--disambiguate=" + prefix)).trim();
    if (
      !/^[a-f0-9]{40}$/.test(commit) ||
      !commit.startsWith(prefix) ||
      (await git("cat-file", "-t", commit)).trim() !== "commit"
    )
      return null;
    const readme = await git(
      "cat-file",
      "blob",
      commit + ":tools/server/README.md",
    );
    const block = extractGeneratedHelpBlock(readme);
    if (!helpBlockFlagRows(block).length) return null;
    const parser = await git("cat-file", "blob", commit + ":common/arg.cpp");
    return {
      method: LLAMA_HELP_COMPARISON_METHOD,
      commit,
      sourceHash: hashHelpBlock(block),
      parserHash: createHash("sha256").update(parser).digest("hex"),
      missingRows: phantomHelpRows(block, parser).length,
    };
  } catch (err) {
    logger.debug(
      { err, prefix },
      "Cannot inspect llama.cpp help at the build commit",
    );
    return null;
  }
}
