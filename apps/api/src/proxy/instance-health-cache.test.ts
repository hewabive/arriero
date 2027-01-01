import type { Instance } from "@arriero/core";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { test } from "node:test";

import {
  forgetResidencyHealth,
  getResidencyHealth,
  refreshResidencyHealth,
  residencyReadingSuperseded,
  resetResidencyHealthCache,
} from "./instance-health-cache.js";

function instance(input: Partial<Instance>): Instance {
  return {
    name: input.name ?? "residency-test",
    kind: input.kind ?? "llama-server",
    rpcWorkers: input.rpcWorkers ?? [],
    binaryPath: input.binaryPath ?? "/bin/sh",
    binaryPathRefId: input.binaryPathRefId ?? "test-binary",
    cwd: input.cwd ?? tmpdir(),
    args: input.args ?? {},
    env: {},
    memory: input.memory ?? [],
    status: input.status ?? "stopped",
    pid: input.pid ?? null,
  };
}

test("residency cache serves the stored value until refreshed", async () => {
  resetResidencyHealthCache();
  const inst = instance({ name: "residency-cache-a" });

  const first = await getResidencyHealth(inst, []);
  const cached = await getResidencyHealth(inst, []);
  assert.equal(cached, first);

  const refreshed = await getResidencyHealth(inst, [], "live");
  assert.notEqual(refreshed, first);

  const afterRefresh = await getResidencyHealth(inst, []);
  assert.equal(afterRefresh, refreshed);
});

test("refreshResidencyHealth prunes instances that are no longer targets", async () => {
  resetResidencyHealthCache();
  const inst = instance({ name: "residency-cache-b" });

  await refreshResidencyHealth([inst], [inst]);
  const warmed = await getResidencyHealth(inst, []);

  await refreshResidencyHealth([], []);
  const afterPrune = await getResidencyHealth(inst, []);
  assert.notEqual(afterPrune, warmed);
});

test("a hanging neighbor contributes its last known health until it is forgotten", async (t) => {
  resetResidencyHealthCache();
  let hanging = false;
  const server = createServer((request, response) => {
    request.resume();
    if (!hanging) response.end("{}");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const inst = instance({
    name: "residency-cache-slow",
    kind: "vllm",
    status: "running",
    args: {
      "--host": "127.0.0.1",
      "--port": (server.address() as AddressInfo).port,
    },
  });
  const known = await getResidencyHealth(inst, [], "live");
  assert.equal(known.health.probe.health.ok, true);

  hanging = true;
  assert.equal(await getResidencyHealth(inst, [], "prompt"), known);
  await refreshResidencyHealth([inst], [inst]);
  assert.equal(await getResidencyHealth(inst, []), known);

  hanging = false;
  const released = performance.now();
  assert.equal(await getResidencyHealth(inst, [], "prompt"), known);
  const fresh = await getResidencyHealth(inst, [], "prompt", released);
  assert.ok(fresh.startedAt >= released);
  assert.equal(await getResidencyHealth(inst, []), fresh);

  hanging = true;
  assert.equal(residencyReadingSuperseded(inst, fresh), false);
  assert.equal(
    residencyReadingSuperseded({ ...inst, status: "exited" }, fresh),
    true,
  );
  forgetResidencyHealth(inst.name);
  assert.equal(residencyReadingSuperseded(inst, fresh), true);
  const measured = await getResidencyHealth(inst, [], "prompt");
  assert.equal(measured.health.probe.health.ok, false);
});
