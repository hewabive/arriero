import assert from "node:assert/strict";
import test from "node:test";

import { registryEntryForName } from "./registry.js";

test("registryEntryForName builds canonical argument metadata", () => {
  const option = registryEntryForName("--device")?.option;

  assert.equal(option?.primaryName, "--device");
  assert.deepEqual(option?.names, ["--device", "-dev"]);
  assert.equal(option?.valueType, "list");
  assert.equal(option?.control.kind, "csv-list");
  assert.equal(option?.control.cliEncoding, "csv");
  assert.equal(option?.compatibility.metadataSource, "registry");
  assert.equal(option?.compatibility.presentInBinary, false);
  assert.equal(option?.helpRuSource, "fallback");
});

test("registryEntryForName allows explicit control overrides", () => {
  const option = registryEntryForName("--api-key")?.option;

  assert.equal(option?.control.kind, "secret");
  assert.equal(option?.control.cliEncoding, "csv");
  assert.equal(option?.control.presetSupport, "router-managed");
});

test("registryEntryForName reads model-managed preset policy", () => {
  const option = registryEntryForName("--model")?.option;

  assert.equal(option?.control.presetSupport, "model-managed");
});

test("registryEntryForName treats dashless preset-only keys as runtime supported", () => {
  const option = registryEntryForName("stop-timeout")?.option;

  assert.equal(option?.primaryName, "stop-timeout");
  assert.deepEqual(option?.names, ["stop-timeout"]);
  assert.equal(option?.control.presetSupport, "preset-only");
  assert.equal(option?.compatibility.metadataSource, "registry");
  assert.equal(option?.compatibility.presentInBinary, true);
});
