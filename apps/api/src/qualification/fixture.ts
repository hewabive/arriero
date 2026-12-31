import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { config } from "../config.js";

const server = `
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
if (process.env.IGNORE_TERM === "worker") {
  const worker = spawn(process.execPath, ["-e",
    "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(1), 15000); process.send('ready');"
  ], { stdio: ["ignore","inherit","inherit","ipc"] });
  await once(worker, "message");
}
const flag = key => process.argv[process.argv.indexOf(key) + 1];
process.on("SIGTERM", () => {
  if (process.env.IGNORE_TERM !== "server") process.exit(0);
});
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
    send({content:request.messages[0].content.split(" ").at(-1)});
  }
  send({},request.tools ? "tool_calls" : "stop");
  res.end("data: [DONE]\\n\\n");
}).listen(Number(flag("--port")), flag("--host"));
`;

export function writeFixture(ignoreTerm?: "server" | "worker") {
  writeFileSync(join(config.dataDir, "server.mjs"), server);
  writeFileSync(
    join(config.dataDir, "fixture.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "fixture",
      name: "Fixture",
      launch: { prefix: ["server.mjs"] },
      concurrencyLimit: 1,
      ...(ignoreTerm ? { shutdown: { gracePeriodSeconds: 1 } } : {}),
      health: { readyField: "loaded", startupTimeoutSeconds: 15 },
    }),
  );
  const file = join(config.dataDir, "run.json");
  writeFileSync(
    file,
    JSON.stringify({
      version: "1",
      nativeVersion: "fixture-native-2",
      env: ignoreTerm ? { IGNORE_TERM: ignoreTerm } : {},
      definition: "fixture.json",
      binary: process.execPath,
      cwd: ".",
      engineConfig: { servedModelName: "fixture" },
    }),
  );
  return file;
}
