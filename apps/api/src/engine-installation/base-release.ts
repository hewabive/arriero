import type { EngineInstallationIdentity } from "@arriero/core";

import { runGit } from "../git/process.js";
import { logger } from "../logger.js";

type BaseRelease = EngineInstallationIdentity["baseRelease"];

export async function llamaBaseRelease(
  repo: string,
  commit: string,
): Promise<BaseRelease> {
  try {
    const refs = await runGit(repo, [
      "for-each-ref",
      "--format=%(refname:strip=2) %(objectname) %(*objectname)",
      "refs/tags/b*",
    ]);
    const tags = new Map<string, string[]>();
    for (const line of refs.stdout.split("\n")) {
      const [tag, object, peeled] = line.split(" ");
      if (!tag || !/^b[0-9]+$/.test(tag) || !object) continue;
      const id = peeled || object;
      tags.set(id, [...(tags.get(id) ?? []), tag]);
    }
    if (!tags.size) return;
    const exact = tags.get(commit);
    if (exact)
      return exact.length === 1
        ? { tag: exact[0]!, commit, distance: 0 }
        : undefined;
    const shallow = await runGit(repo, [
      "rev-parse",
      "--is-shallow-repository",
    ]);
    if (shallow.stdout.trim() !== "false") return;
    const history = await runGit(repo, [
      "--no-replace-objects",
      "rev-list",
      "--parents",
      "--max-count=16384",
      commit,
    ]);
    const parents = new Map<string, string[]>();
    for (const line of history.stdout.trim().split("\n")) {
      const [id, ...ancestors] = line.split(" ");
      if (id) parents.set(id, ancestors);
    }
    let frontier = new Set([commit]);
    const visited = new Set(frontier);
    for (let distance = 1; frontier.size; distance++) {
      const next = new Set<string>();
      let release: BaseRelease;
      for (const id of frontier) {
        const ancestors = parents.get(id);
        if (!ancestors) return;
        for (const ancestor of ancestors) {
          if (visited.has(ancestor)) continue;
          visited.add(ancestor);
          next.add(ancestor);
          const names = tags.get(ancestor);
          if (!names) continue;
          if (release || names.length !== 1) return;
          release = { tag: names[0]!, commit: ancestor, distance };
        }
      }
      if (release) return release;
      frontier = next;
    }
  } catch (err) {
    logger.warn({ err, repo }, "Could not identify llama.cpp base release");
  }
}
