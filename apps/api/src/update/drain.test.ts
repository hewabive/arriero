import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { ServerResponse, IncomingMessage } from "node:http";
import { Socket } from "node:net";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { ServiceDrain } from "./drain.js";

function outgoing() {
  return new ServerResponse(new IncomingMessage(new Socket()));
}

function pendingResult<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("drain closes admission and waits for handlers, body transfer and detached jobs", async () => {
  let active = true;
  const service = new ServiceDrain({ busy: () => (active ? ["jobs"] : []) });
  const messages: string[] = [];
  const token = randomUUID();
  const transfer = outgoing();
  const pending = pendingResult<Response>();
  const handler = service.fetch(transfer, () => pending.promise);
  const drained = pendingResult<void>();
  service.control({ type: "drain", token }, (reply) => {
    assert.equal(reply.token, token);
    messages.push(reply.reason ?? reply.type);
    if (reply.type === "drained") drained.resolve();
  });
  assert.deepEqual(messages, ["HTTP, jobs"]);
  const refused = await service.fetch(outgoing(), () => assert.fail());
  assert.equal(refused.status, 503);
  assert.equal(refused.headers.get("Retry-After"), "2");
  pending.resolve(new Response("ready"));
  await handler;
  await wait(130);
  assert.deepEqual(messages, ["HTTP, jobs"]);
  transfer.emit("close");
  await wait(130);
  assert.deepEqual(messages, ["HTTP, jobs", "jobs"]);
  active = false;
  await drained.promise;
  assert.equal(
    (await service.fetch(outgoing(), () => assert.fail())).status,
    503,
  );
  service.control({ type: "resume", token }, (reply) =>
    assert.equal(reply.type, "resumed"),
  );
  assert.equal(
    (await service.fetch(outgoing(), () => new Response())).status,
    200,
  );
});

test("a cancelled drain cannot close admission again when its worker settles", async () => {
  const stopping = pendingResult<void>();
  let resumed = 0;
  const service = new ServiceDrain({
    busy: () => [],
    pause: () => stopping.promise,
    resume: () => {
      resumed++;
    },
  });
  const messages: string[] = [];
  const capture = (reply: { type: string }) => messages.push(reply.type);
  service.control({ type: "drain", token: "invalid" }, capture);
  service.control({ type: "drain", token: randomUUID() }, capture);
  service.control({ type: "resume" }, capture);
  service.control({ type: "resume" }, capture);
  stopping.resolve();
  await wait(130);
  assert.deepEqual(messages, ["busy"]);
  assert.equal(resumed, 1);
  assert.equal(
    (await service.fetch(outgoing(), () => new Response())).status,
    200,
  );
});

test("observer streams and failed busy checks do not produce false confirmations", async () => {
  let broken = true;
  const service = new ServiceDrain({
    busy() {
      if (broken) throw new Error("unknown");
      return [];
    },
  });
  await service.fetch(outgoing(), () => new Response(), true);
  const messages: string[] = [];
  const capture = (reply: { type: string }) => messages.push(reply.type);
  service.control({ type: "drain", token: randomUUID() }, capture);
  service.control({ type: "resume" }, capture);
  broken = false;
  service.control({ type: "drain", token: randomUUID() }, capture);
  assert.deepEqual(messages, ["refused", "drained"]);
});
