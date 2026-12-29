import type { EngineArgumentExtract } from "@arriero/core";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

import {
  engineArgumentSurfaceHash,
  parseEngineArgumentExtract,
} from "./help-source.js";

function extract(
  options: Partial<EngineArgumentExtract["options"][number]>[],
): EngineArgumentExtract {
  return {
    schema: 1,
    engine: "vllm",
    entrypoint: "vllm serve",
    sourceFiles: ["vllm/engine/arg_utils.py"],
    options: options.map((option) => ({
      flags: ["--flag"],
      group: null,
      help: "",
      choices: null,
      type: null,
      default: null,
      action: null,
      hidden: false,
      origin: "vllm/config/model.py:ModelConfig.field",
      ...option,
    })),
  };
}

describe("parseEngineArgumentExtract", () => {
  it("reports malformed JSON instead of throwing", () => {
    const parsed = parseEngineArgumentExtract("{not json");
    assert.equal(parsed.extract, null);
    assert.match(parsed.error ?? "", /not valid JSON/);
  });

  it("reports a schema mismatch instead of accepting a partial extract", () => {
    const parsed = parseEngineArgumentExtract(
      JSON.stringify({ schema: 1, engine: "vllm" }),
    );
    assert.equal(parsed.extract, null);
    assert.match(parsed.error ?? "", /does not match the schema/);
  });

  it("accepts the declaration format shipped with help editions", () => {
    const parsed = parseEngineArgumentExtract(JSON.stringify(extract([{}])));
    assert.equal(parsed.error, null);
    assert.equal(parsed.extract?.options.length, 1);
  });
});

describe("engineArgumentSurfaceHash", () => {
  it("ignores declaration origin so a moved declaration is not a drift signal", () => {
    const left = extract([{ flags: ["--model"], help: "Model." }]);
    const right = extract([
      {
        flags: ["--model"],
        help: "Model.",
        origin: "vllm/config/moved.py:X.y",
      },
    ]);
    assert.equal(
      engineArgumentSurfaceHash(left),
      engineArgumentSurfaceHash(right),
    );
  });

  it("changes when help text changes", () => {
    const left = extract([{ flags: ["--model"], help: "Model." }]);
    const right = extract([{ flags: ["--model"], help: "Model path." }]);
    assert.notEqual(
      engineArgumentSurfaceHash(left),
      engineArgumentSurfaceHash(right),
    );
  });

  it("changes when a choice is added", () => {
    const left = extract([{ flags: ["--dtype"], choices: ["auto"] }]);
    const right = extract([{ flags: ["--dtype"], choices: ["auto", "half"] }]);
    assert.notEqual(
      engineArgumentSurfaceHash(left),
      engineArgumentSurfaceHash(right),
    );
  });

  it("is stable across repeated serialization", () => {
    const value = extract([{ flags: ["--model"] }]);
    const roundTripped = parseEngineArgumentExtract(JSON.stringify(value));
    assert.equal(
      engineArgumentSurfaceHash(value),
      engineArgumentSurfaceHash(roundTripped.extract!),
    );
  });
});

describe("bundled help CLI", () => {
  for (const engine of ["vllm", "sglang"]) {
    it(`directs ${engine} diffs to the publisher`, () => {
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "src/arguments/docs-source-sync-cli.ts",
          "--engine",
          engine,
          "--diff",
        ],
        { cwd: new URL("../../", import.meta.url), encoding: "utf8" },
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /publisher\.py inventory and prepare/);
    });
  }
  for (const args of [[], ["--engine", "vllm"], ["--engine", "sglang"]]) {
    it(`rejects snapshot writes for ${args[1] ?? "llama.cpp"} before probing a checkout`, () => {
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "src/arguments/docs-source-sync-cli.ts",
          ...args,
          "--write",
        ],
        { cwd: new URL("../../", import.meta.url), encoding: "utf8" },
      );
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /read-only.*publisher\.py/);
    });
  }
});
