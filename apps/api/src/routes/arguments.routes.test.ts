import assert from "node:assert/strict";
import { test } from "node:test";

import { Hono } from "hono";

import { registerArgumentRoutes } from "./arguments.routes.js";

function appWithRoutes() {
  const app = new Hono();
  registerArgumentRoutes(app);
  return app;
}

test("argument catalog rejects an unknown instance kind", async () => {
  const response = await appWithRoutes().request(
    "/api/llama-args?kind=unknown-engine",
  );
  assert.equal(response.status, 400);
  const payload = (await response.json()) as { error: string };
  assert.match(payload.error, /unknown instance kind/);
});

test("argument catalog rejects kinds without a help parser", async () => {
  const response = await appWithRoutes().request(
    "/api/llama-args?kind=rpc-worker",
  );
  assert.equal(response.status, 400);
  const payload = (await response.json()) as { error: string };
  assert.match(payload.error, /no argument catalog for instance kind/);
});

test("argument catalog defaults to the llama-server parser without a kind", async () => {
  const response = await appWithRoutes().request(
    "/api/llama-args?binaryPath=/nonexistent/llama-server",
  );
  assert.equal(response.status, 400);
  const payload = (await response.json()) as { error: string };
  assert.doesNotMatch(payload.error, /instance kind/);
});

test("retiring Python checkout comparisons preserves catalogs and the llama.cpp report", async () => {
  const app = appWithRoutes();
  const path = "/api/engine-args/help-sources";
  const list = await app.request(path);
  assert.deepEqual(await list.json(), { data: [] });
  const response = await app.request("/api/engine-args/references");
  const { data } = await response.json();
  assert.deepEqual(
    data.map((row: { engineId: string }) => row.engineId),
    ["vllm", "sglang"],
  );
  for (const row of data) {
    assert.ok(row.total > 0);
    const reference = await app.request(
      "/api/engine-args/" + row.engineId + "/reference",
    );
    const catalog = (await reference.json()).data;
    assert.equal(row.total, catalog.options.length);
    assert.equal(
      row.documented,
      catalog.options.filter((o: { doc: { exists: boolean } }) => o.doc.exists)
        .length,
    );
    for (const suffix of ["", "/diff"]) {
      const retired = await app.request(path + "/" + row.engineId + suffix);
      assert.equal(retired.status, 410);
      assert.match((await retired.json()).error, /publisher\.py/);
    }
  }
  const llama = await app.request(path + "/llama-cpp");
  assert.equal(llama.status, 200);
  assert.equal((await llama.json()).data.kind, "help-block");
});
