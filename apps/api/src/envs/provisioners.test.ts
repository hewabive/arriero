import { environmentDescriptor, EnvironmentSpecSchema } from "@arriero/core";
import assert from "node:assert/strict";
import test from "node:test";

import { environmentProvisioner } from "./provisioners.js";

test("only stable vLLM CPU pins allow the module to report the base release", () => {
  function validation(engine: string, variant: string, version: string) {
    const spec = EnvironmentSpecSchema.parse({
      engine,
      variant,
      version,
      pythonVersion: "3.12",
      id: "version-test",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      pathCatalogEntryId: null,
    });
    return environmentProvisioner(spec.engine)
      .validationCommand(spec, "/final")
      .at(-1)!;
  }

  const cpu = validation("vllm", "cpu", "0.36.0+cpu");
  assert.ok(cpu.includes(`metadata.version('vllm') == "0.36.0+cpu"`));
  assert.ok(cpu.includes('vllm.__version__ in ["0.36.0+cpu","0.36.0"]'));
  for (const [engine, variant, version] of [
    ["vllm", "cuda", "0.36.0+cpu"],
    ["vllm", "cpu", "0.36.0+custom"],
    ["vllm", "cpu", "0.36.0.dev1+cpu"],
    ["vllm", "cpu", "0.36.0"],
    ["sglang", "cuda", "1.0.1+cpu"],
  ] as const) {
    const script = validation(engine, variant, version);
    assert.ok(script.includes(`${engine}.__version__ == "${version}"`));
  }
});

function openWebuiSpec(source?: unknown) {
  return EnvironmentSpecSchema.parse({
    engine: "open-webui",
    version: "0.11.0",
    pythonVersion: "3.12",
    id: "open-webui-provisioner-test",
    pathCatalogEntryId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...(source !== undefined ? { source } : {}),
  });
}

test("open-webui provisioner installs the pinned PyPI distribution", () => {
  const provisioner = environmentProvisioner("open-webui");
  assert.equal(provisioner.entrypointRelative, "bin/open-webui");
  assert.equal(environmentDescriptor("open-webui").instanceKind, null);
  assert.deepEqual(provisioner.requirements(openWebuiSpec()), [
    "open-webui==0.11.0",
  ]);
});

test("open-webui validation imports the module and pins the metadata version", () => {
  const provisioner = environmentProvisioner("open-webui");
  const command = provisioner.validationCommand(openWebuiSpec(), "/final");
  const script = command.at(-1) ?? "";
  assert.match(script, /import open_webui/);
  assert.match(script, /metadata\.version\('open-webui'\) == "0\.11\.0"/);
  assert.doesNotMatch(script, /__version__/);
});

test("open-webui availability needs no accelerator", () => {
  const provisioner = environmentProvisioner("open-webui");
  const availability = provisioner.availability(openWebuiSpec(), {
    accelerators: [],
    installed: true,
    rocmDeviceAvailable: false,
  });
  assert.deepEqual(availability, {
    availability: "usable",
    availabilityReason: null,
  });
});
