import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  AppVersionSchema,
  UpdateJobSchema,
  UpdateOperationSchema,
  updateApplied,
  updateRequest,
} from "@arriero/core";

test("checkout movement, a stale boot and a different release cannot complete an update", () => {
  const from = "a".repeat(40),
    target = "b".repeat(40),
    boot = randomUUID();
  const version = AppVersionSchema.parse({
    commit: from,
    confirmedCommit: from,
    shortCommit: null,
    committedAt: null,
    branch: "main",
    dirty: false,
    isGitRepo: true,
    mode: "serve",
    supervised: true,
    canUpdate: true,
    updateBlockedReason: null,
    behindCount: 1,
    upstreamCommit: target,
    updateAvailable: true,
    lastCheckedAt: null,
    bootId: boot,
  });
  const approval = UpdateOperationSchema.parse(updateRequest(version));
  assert.deepEqual(approval, { from, target, boot, restart: true });
  assert.throws(() => updateRequest({ ...version, bootId: "" }));
  assert.throws(() => updateRequest({ ...version, confirmedCommit: null }));
  const job = UpdateJobSchema.parse({
    id: "test",
    status: "running",
    steps: [],
    currentStep: "restart",
    fromCommit: from,
    fromBoot: boot,
    toCommit: target,
    willRestart: true,
    startedAt: "now",
    finishedAt: null,
    logPath: "update.log",
    error: null,
  });
  const next = {
    ...version,
    commit: target,
    confirmedCommit: target,
    bootId: randomUUID(),
  };
  assert.equal(updateApplied(job, next), true);
  for (const change of [
    { confirmedCommit: from },
    { confirmedCommit: null },
    { bootId: boot },
    { commit: from },
    { commit: "c".repeat(40) },
  ]) {
    assert.equal(updateApplied(job, { ...next, ...change }), false);
  }
  assert.equal(updateApplied({ ...job, status: "failed" }, next), false);
  assert.equal(updateApplied({ ...job, willRestart: false }, next), false);
});
