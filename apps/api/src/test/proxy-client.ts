import { Hono } from "hono";
import assert from "node:assert/strict";

import { apiProxyInflight } from "../proxy/inflight.js";
import { registerOpenAiProxyRoutes } from "../proxy/protocol-routes.js";
import { registerProxyRoutes } from "../routes/proxy.routes.js";

export function createProxyClient() {
  const app = new Hono();
  registerProxyRoutes(app);
  registerOpenAiProxyRoutes(app, "/v1");

  const post = async (
    path: string,
    body: unknown,
    signal = AbortSignal.timeout(15000),
  ) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify(body),
    });
  const completion = (model: string, content: string) => ({
    model,
    stream: true,
    messages: [{ role: "user", content }],
  });

  return {
    app,
    chat: (model: string, content: string, signal?: AbortSignal) =>
      post("/v1/chat/completions", completion(model, content), signal),
    delegated: (
      instanceId: string,
      content: string,
      options: { model?: string; priority?: number } = {},
    ) =>
      post("/api/proxy/serve", {
        instanceId,
        ...options,
        protocol: "openai",
        endpoint: "chat.completions",
        stream: true,
        body: completion(options.model ?? instanceId, content),
      }),
    cancel: async (modelId: string) => {
      const entry = apiProxyInflight.snapshotByModel().get(modelId)?.[0];
      assert.ok(entry);
      const control = await apiProxyInflight.requestControl(entry.id, "cancel");
      assert.equal(control.status, "ok");
    },
  };
}
