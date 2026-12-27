import assert from "node:assert/strict";
import test from "node:test";
import { runMigrations } from "./index.js";

test("a successful migration must be verifiable and repeatable", () => {
  let done = false;
  const rows = [
    {
      id: "one",
      describe: "test",
      isApplied: () => done,
      apply: () => {
        done = true;
      },
    },
  ];
  assert.deepEqual(runMigrations(rows), { applied: ["one"], confirmed: true });
  assert.deepEqual(runMigrations(rows), { applied: [], confirmed: true });
});

test("a failed or incomplete conversion prevents dependent steps and confirmation", () => {
  for (const apply of [
    () => {},
    () => {
      throw new Error("failed");
    },
  ]) {
    let ran = false;
    const entry = {
      id: "one",
      describe: "test",
      isApplied: () => false,
      apply,
    };
    assert.deepEqual(
      runMigrations([
        entry,
        {
          ...entry,
          id: "two",
          apply: () => {
            ran = true;
          },
        },
      ]),
      { applied: [], confirmed: false },
    );
    assert.equal(ran, false);
  }
});
