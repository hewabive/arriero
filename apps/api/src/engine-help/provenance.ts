import {
  HelpEditionIdSchema,
  HelpRepositorySchema,
  type HelpReview,
} from "@arriero/core";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../utils/atomic-write.js";
import { checkedDirectory } from "./editions.js";

export function editionProvenance(root: string, id: string) {
  const dir = join(root, "provenance");
  if (!checkedDirectory(dir)) return;
  const path = join(dir, HelpEditionIdSchema.parse(id) + ".json");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32768)
    throw new Error("Invalid edition provenance");
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (data.id !== id) throw new Error("Mismatched edition provenance");
  return {
    repository: HelpRepositorySchema.parse(data.repository),
    packageCommit: data.packageCommit as unknown,
  };
}

export function editionOrigin(root: string, id: string) {
  return editionProvenance(root, id)?.repository;
}

export function recordEditionOrigin(root: string, review: HelpReview) {
  const { repository, release, indexCommit } = review;
  if (!repository || !release) return;
  const dir = join(root, "provenance");
  if (!checkedDirectory(dir)) mkdirSync(dir, { recursive: true });
  const { id, packageCommit } = release;
  atomicWriteFile(
    join(dir, id + ".json"),
    JSON.stringify({ repository, id, packageCommit, indexCommit }) + "\n",
  );
}
