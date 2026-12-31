import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { once } from "node:events";

import { getInstance } from "../instances/repository.js";
import { createChatClient, qualifyChat } from "./chat.js";
import { writeFixture } from "./fixture.js";
import { qualify, shutdown } from "./run.js";

test("qualification starts a managed engine, routes its model, restarts on demand and stops it", async (t) => {
  t.after(shutdown);
  const file = writeFixture();
  const report = await qualify(file, AbortSignal.timeout(30_000));
  assert.equal(report.passed, true);
  assert.equal(report.model, "fixture");
  assert.equal(report.nativeVersion, "fixture-native-2");
  assert.equal(
    getInstance("qualification")?.scheduling?.evictionPolicy,
    "never",
  );
  assert.equal(report.shutdownVerified, true);
  for (const stop of Object.values(report.stops)) {
    assert.ok(stop?.cleanedUp && stop.graceful);
    assert.equal(stop.exitCode, 0);
    assert.equal(stop.signal, null);
    assert.equal(stop.escalated, false);
  }
  assert.deepEqual(Object.keys(report.checks), [
    "chat",
    "stream",
    "parallelClients",
    "cancelAndRecover",
    "reasoning",
    "tools",
  ]);
  for (const check of Object.values(report.checks))
    assert.equal(check.ok, true, check.error);
});

test("empty answers, truncated SSE, duplicate replies and missing capabilities cannot pass", async (t) => {
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    if (request.stream) {
      res.setHeader("content-type", "text/event-stream");
      return res.end(
        'data: {"choices":[{"delta":{"content":"Arriero OK"}}]}\n\n',
      );
    }
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              reasoning_content: "Arriero OK",
              content: /Arriero (Red|Blue)$/.test(request.messages[0].content)
                ? "Arriero Red"
                : "",
            },
            finish_reason: "stop",
          },
        ],
      }),
    );
  });
  upstream.listen(0, "127.0.0.1");
  t.after(() => {
    upstream.close();
  });
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const signal = AbortSignal.timeout(10_000);
  const client = createChatClient(
    "http://127.0.0.1:" + address.port,
    "fixture",
    signal,
  );
  const checks = await qualifyChat(client, signal);
  for (const check of Object.values(checks)) assert.equal(check.ok, false);
  assert.match(checks.stream?.error ?? "", /Unterminated/);
  assert.match(checks.chat?.error ?? "", /content/);
  assert.match(checks.parallelClients?.error ?? "", /content/);
});
