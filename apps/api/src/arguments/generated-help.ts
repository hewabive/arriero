import { createHash } from "node:crypto";
import { normalizeHelpPayload } from "./help-source.js";

const helpStartMarker = "<!-- HELP_START -->";
const helpEndMarker = "<!-- HELP_END -->";
export function hashHelpBlock(block: string) {
  return createHash("sha256").update(block).digest("hex");
}

export function extractGeneratedHelpBlock(readme: string) {
  const normalized = readme.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const start = normalized.indexOf(helpStartMarker);
  const endStart = normalized.indexOf(
    helpEndMarker,
    start + helpStartMarker.length,
  );

  if (start === -1 || endStart === -1 || endStart <= start) {
    throw new Error(
      `Generated help block markers not found: ${helpStartMarker} / ${helpEndMarker}`,
    );
  }

  return normalizeHelpPayload(
    normalized.slice(start, endStart + helpEndMarker.length),
  );
}

export function helpBlockFlagRows(block: string) {
  const rows: { label: string; flags: string[] }[] = [];
  for (const line of block.split("\n")) {
    if (!line.startsWith("|")) {
      continue;
    }
    const cellEnd = line.indexOf("|", 1);
    if (cellEnd === -1) {
      continue;
    }
    const cell = line.slice(1, cellEnd).trim();
    if (!cell.startsWith("`")) {
      continue;
    }
    const label = cell.replace(/^`|`$/g, "").trim();
    const flags = label
      .split(",")
      .map((part) => part.trim().split(/\s+/)[0] ?? "")
      .filter((token) => token.startsWith("-"));
    if (flags.length > 0) {
      rows.push({ label, flags });
    }
  }
  return rows;
}

export function phantomHelpRows(block: string, argParserSource: string) {
  const quotedFlags = new Set(
    [...argParserSource.matchAll(/"(-[^"]*)"/g)].map((match) => match[1]),
  );
  return helpBlockFlagRows(block)
    .filter((row) => !row.flags.some((flag) => quotedFlags.has(flag)))
    .map((row) => row.label);
}
