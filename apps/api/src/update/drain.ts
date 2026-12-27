import type { ServerResponse } from "node:http";
import type { Http2ServerResponse } from "node:http2";
import { z } from "zod";

type DrainHooks = {
  busy: () => string[];
  pause?: () => void | Promise<unknown>;
  resume?: () => void;
};

const control = z.discriminatedUnion("type", [
  z.object({ type: z.literal("drain"), token: z.string().uuid() }).strict(),
  z
    .object({ type: z.literal("resume"), token: z.string().uuid().optional() })
    .strict(),
]);

export class ServiceDrain {
  private requests = 0;
  private paused: string | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly hooks: DrainHooks) {}

  async fetch(
    outgoing: ServerResponse | Http2ServerResponse,
    handle: () => Response | Promise<Response>,
    observer = false,
  ): Promise<Response> {
    if (this.paused)
      return new Response("Release activation in progress", {
        status: 503,
        headers: { "Retry-After": "2" },
      });
    this.requests++;
    try {
      return await handle();
    } finally {
      if (observer || outgoing.destroyed || outgoing.writableFinished)
        this.requests--;
      else
        outgoing.once("close", () => {
          this.requests--;
        });
    }
  }

  control(
    message: unknown,
    send: (reply: { type: string; token: string; reason?: string }) => void,
  ) {
    const input = control.safeParse(message);
    if (!input.success) return;
    const { type, token } = input.data;
    if (type === "resume") {
      clearTimeout(this.timer);
      if (this.paused) this.hooks.resume?.();
      this.paused = undefined;
      if (token) send({ type: "resumed", token });
      return;
    }
    if (this.paused) {
      send({ type: "refused", token });
      return;
    }
    this.paused = token;
    let last = "";
    let waiting = false;
    const check = () => {
      try {
        const busy = this.hooks.busy();
        if (waiting) busy.push("background workers");
        if (this.requests) busy.unshift("HTTP");
        if (!busy.length) return send({ type: "drained", token });
        const reason = busy.join(", ");
        if (reason !== last) send({ type: "busy", token, reason });
        last = reason;
        this.timer = setTimeout(check, 100);
      } catch {
        send({ type: "refused", token });
      }
    };
    try {
      const stopping = this.hooks.pause?.();
      if (stopping) {
        waiting = true;
        void stopping.then(
          () => {
            waiting = false;
          },
          () => {
            if (this.paused === token) {
              clearTimeout(this.timer);
              send({ type: "refused", token });
            }
          },
        );
      }
      check();
    } catch {
      send({ type: "refused", token });
    }
  }
}
