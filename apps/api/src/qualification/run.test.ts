import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { once } from "node:events";

import { config } from "../config.js";
import { getInstance } from "../instances/repository.js";
import { createChatClient, qualifyChat } from "./chat.js";
import { qualify, shutdown } from "./run.js";

const server = `
import { createServer } from "node:http";
const flag = key => process.argv[process.argv.indexOf(key) + 1];
let loaded = false;
createServer(async (req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/health") {
    res.end(JSON.stringify({loaded}));
    loaded = true;
    return;
  }
  if (req.url === "/v1/models" && loaded) return res.end('{"data":[{"id":"fixture"}]}');
  let body = "";
  for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  if (request.model !== "fixture" || req.url !== "/v1/chat/completions") return res.writeHead(400).end();
  res.setHeader("content-type", "text/event-stream");
  const send = (delta, finish_reason = null) =>
    res.write("data: " + JSON.stringify({choices:[{index:0,delta,finish_reason}]}) + "\\n\\n");
  if (request.tools) {
    send({tool_calls:[{index:0,id:"call",type:"function",function:{name:"weather",arguments:JSON.stringify({city:"Paris"})}}]});
  } else if (request.reasoning_effort === "low") {
    send({reasoning_content:"Multiply"});
    send({content:"323"});
  } else {
    send({content:"Arriero "});
    if (request.messages[0].content.startsWith("Count")) {
      const timer = setTimeout(() => res.end(), 2000);
      res.on("close", () => clearTimeout(timer));
      return;
    }
    send({content:"OK"});
  }
  send({},request.tools ? "tool_calls" : "stop");
  res.end("data: [DONE]\\n\\n");
}).listen(Number(flag("--port")), flag("--host"));
`;

test("qualification starts a managed engine, routes its model, restarts on demand and stops it", async (t) => {
  t.after(shutdown);
  writeFileSync(join(config.dataDir, "server.mjs"), server);
  writeFileSync(
    join(config.dataDir, "fixture.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "fixture",
      name: "Fixture",
      launch: { prefix: ["server.mjs"] },
      concurrencyLimit: 1,
      health: { readyField: "loaded", startupTimeoutSeconds: 15 },
    }),
  );
  const file = join(config.dataDir, "run.json");
  writeFileSync(
    file,
    JSON.stringify({
      version: "1",
      definition: "fixture.json",
      binary: process.execPath,
      cwd: ".",
      engineConfig: { servedModelName: "fixture" },
    }),
  );
  const report = await qualify(file, AbortSignal.timeout(30_000));
  assert.equal(report.model, "fixture");
  assert.equal(
    getInstance("qualification")?.scheduling?.evictionPolicy,
    "never",
  );
  assert.equal(report.shutdownVerified, true);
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

test("empty answers, truncated SSE and missing capabilities cannot pass", async (t) => {
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (JSON.parse(body).stream) {
      res.setHeader("content-type", "text/event-stream");
      return res.end(
        'data: {"choices":[{"delta":{"content":"Arriero OK"}}]}\n\n',
      );
    }
    res.end(
      JSON.stringify({
        choices: [
          {
            message: { reasoning_content: "Arriero OK", content: "" },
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
});
