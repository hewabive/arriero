import assert from "node:assert/strict";
import test from "node:test";
import { UpdatePreparationRequestSchema } from "@arriero/core";

test("preparation requests cannot start or restart an application or specify a directory", () => {
  const request = {
    from: "a".repeat(40),
    target: "b".repeat(40),
    boot: "c446493a-8b94-478e-a06d-52a34cc60aba",
  };
  assert.equal(UpdatePreparationRequestSchema.parse(request).offline, false);
  for (const extra of [
    { restart: true },
    { directory: "/" },
    { command: "install" },
  ])
    assert.equal(
      UpdatePreparationRequestSchema.safeParse({ ...request, ...extra })
        .success,
      false,
    );
});
