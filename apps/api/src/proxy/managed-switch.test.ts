import { InstanceCreateSchema, instanceEndpointId } from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";

import { config } from "../config.js";
import { createInstance, getInstance } from "../instances/repository.js";
import { createPathCatalogEntry } from "../path-catalog/repository.js";
import { startManagedInstance } from "../process/managed-lifecycle.js";
import { supervisor } from "../process/supervisor.js";
import {
  RESOURCES_FILE,
  resetResourcePoolsCache,
} from "../resources/repository.js";
import { unusedPort } from "../test/unused-port.js";
import { getApiProxyPlanPreview } from "./idle-maintenance.js";
import { registerOpenAiProxyRoutes } from "./protocol-routes.js";
import { createApiProxyQuickRoute } from "./repository.js";

const server = `import { createServer } from "node:http";
import {existsSync, writeFileSync} from "node:fs";
if (!process.argv.includes("--port")) process.exit(0);
if (process.argv.includes("stub/stop-instance-next") && !existsSync("released")) process.exit(1);
let state = "loaded";
let direct = null;
const router = process.argv.includes("--models-preset");
createServer((req,res)=>{
  req.resume();
  res.setHeader("content-type","application/json");
  if (req.url === "/models/unload") {
    direct?.destroy();
    state="unloaded";
  }
  if (req.url === "/health" && direct && !router) return setTimeout(()=>res.end("{}"), 750);
  if (req.url === (router ? "/slots?model=routed&autoload=false" : "/slots")) {
    if (router && direct) return res.end('[{"id":0}]');
    return res.end(JSON.stringify([{id:0,is_processing:direct !== null}]));
  }
  if (req.url === "/v1/models") return res.end(JSON.stringify({data:[{id:"routed",status:{value:state}}]}));
  if (router && req.url === "/props") return res.end('{"role":"router"}');
  if (req.url === "/v1/chat/completions") {
    res.setHeader("content-type","text/event-stream");
    if (req.headers["x-direct"]) {
      direct = res;
      res.write("data: start\\n\\n");
      return setTimeout(()=>{
        direct = null;
        res.end("data: [DONE]\\n\\n");
      }, 2200);
    }
    return res.end('data: {"choices":[{"index":0,"delta":{"content":"ready"},"finish_reason":"stop"}]}\\n\\ndata: [DONE]\\n\\n');
  }
  res.end(req.url === "/slots" ? '[{"id":0,"is_processing":false}]' : "{}");
}).listen(Number(process.argv[process.argv.indexOf("--port")+1]), "127.0.0.1");
process.on("SIGTERM",()=>setTimeout(()=>{
  if (process.argv.includes("stub/stop-instance-first")) writeFileSync("released", "yes");
  process.exit(0);
},300));
`;

for (const action of ["stop-instance", "unload-model"]) {
  test(
    action === "stop-instance"
      ? "stop-instance waits for direct traffic despite cached idle slots and slow health"
      : "unload-model waits for confirmed idle model slots even when global slots are idle",
    { timeout: 30000 },
    async (t) => {
      t.after(async () => {
        await supervisor.shutdownAll(1500);
      });
      const cwd = config.dataDir;
      writeFileSync(
        RESOURCES_FILE,
        JSON.stringify([
          {
            id: "host",
            name: "Host",
            kind: "host",
            capacityBytes: 100,
            reservedBytes: 0,
            autoCapacity: false,
            deviceRef: null,
          },
        ]),
      );
      resetResourcePoolsCache();
      const path = join(cwd, "llama-server-" + action + ".mjs");
      writeFileSync(path, "#!" + process.execPath + "\n" + server, {
        mode: 0o755,
      });
      const preset = join(cwd, "fixture.ini");
      writeFileSync(preset, "[routed]\n");
      const ref = createPathCatalogEntry({
        kind: "binary",
        name: action,
        path,
      }).id;
      async function seed(name: string, router: boolean) {
        const port = await unusedPort();
        const instance = createInstance(
          InstanceCreateSchema.parse({
            name,
            kind: "llama-server",
            scheduling: { evictionPolicy: "idle-only" },
            binaryPathRefId: ref,
            cwd,
            args: {
              "--host": "127.0.0.1",
              "--port": port,
              ...(router
                ? { "--models-preset": preset }
                : { "--hf-repo": "stub/" + name }),
            },
            memory: [{ poolId: "host", bytes: 70 }],
          }),
        );
        const { target } = createApiProxyQuickRoute({
          targetName: name,
          modelId: name,
          model: router ? "routed" : null,
          endpointId: instanceEndpointId(name),
        });
        return { instance, target, port };
      }
      const router = action === "unload-model";
      const first = await seed(action + "-first", router);
      await startManagedInstance(first.instance);
      const url = "http://127.0.0.1:" + first.port;
      for (let n = 0; n < 100; n++) {
        if (
          await fetch(url + "/health").then(
            (r) => r.ok,
            () => false,
          )
        )
          break;
        await pause(30);
      }
      const next = await seed(action + "-next", false);
      const preview = await getApiProxyPlanPreview({
        mode: "request",
        requestedTargetId: next.target.id,
      });
      assert.equal(
        preview.plan.actions[0]?.type,
        action,
        JSON.stringify(preview.plan),
      );
      const app = new Hono();
      registerOpenAiProxyRoutes(app, "/v1");
      const ask = async () => {
        const response = await app.request("/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: next.instance.name,
            stream: true,
            messages: [{ role: "user", content: "ping" }],
          }),
          signal: AbortSignal.timeout(12000),
        });
        const body = await response.text();
        assert.equal(response.status, 200, body);
        assert.match(body, /ready/);
      };
      const direct = await fetch(url + "/v1/chat/completions", {
        method: "POST",
        headers: { "x-direct": "true" },
        signal: AbortSignal.timeout(12000),
      });
      assert.equal(direct.status, 200);
      const [stream, swap] = await Promise.allSettled([direct.text(), ask()]);
      if (stream.status === "rejected") throw stream.reason;
      if (swap.status === "rejected") throw swap.reason;
      assert.match(stream.value, /\[DONE\]/);
      if (router) {
        const models = await fetch(url + "/v1/models");
        assert.match(await models.text(), /unloaded/);
        await ask();
      } else {
        assert.equal(getInstance(first.instance.name)?.status, "exited");
      }
    },
  );
}
