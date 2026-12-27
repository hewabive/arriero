import {
  UpdateJobStartSchema,
  UpdatePlanSchema,
  UpdateOperationSchema,
  UpdatePreparationRequestSchema,
} from "@arriero/core";
import { parseJsonBody } from "./validation.js";
import type { Hono } from "hono";

import { invalidateAppVersionCache, updateFleet } from "../update/fleet.js";
import { tailUpdateLog } from "../update/logs.js";
import { getUpdateJob, latestUpdateJob } from "../update/repository.js";
import {
  appVersionWithRuntimeInfo,
  restartBlockedReason,
  scheduleAppRestart,
  withRuntimeInfo,
} from "../update/restart.js";
import { updateRunner } from "../update/runner.js";
import { managedLaunch } from "../update/managed.js";
import {
  cancelPreparation,
  preparationJob,
  preparingUpdate,
  startPreparation,
} from "../update/preparation-jobs.js";
import { checkForUpdate, isSupervised } from "../update/version.js";

export function registerUpdateRoutes(app: Hono) {
  app.use("/api/update/*", async (c, next) => {
    if (
      managedLaunch &&
      c.req.method === "POST" &&
      c.req.path !== "/api/update/restart" &&
      c.req.path !== "/api/update/check"
    )
      return c.json(
        { error: "Use the release launcher for managed updates" },
        409,
      );
    return next();
  });
  app.get("/api/version", (c) => {
    return c.json({ data: appVersionWithRuntimeInfo() });
  });

  app.get("/api/update/fleet", async (c) => {
    return c.json({ data: await updateFleet() });
  });

  app.post("/api/update/check", async (c) => {
    if (managedLaunch)
      return c.json({ data: appVersionWithRuntimeInfo(), fetchError: null });
    const { version, fetchError } = await checkForUpdate();
    invalidateAppVersionCache();
    return c.json({ data: withRuntimeInfo(version), fetchError });
  });

  app.post("/api/update/restart", (c) => {
    const blocked = restartBlockedReason(isSupervised());
    if (blocked) {
      return c.json({ error: blocked }, 409);
    }
    if (updateRunner.isRunning() || preparingUpdate()) {
      return c.json({ error: "an update or preparation is running" }, 409);
    }
    return c.json({ data: scheduleAppRestart() }, 202);
  });

  app.get("/api/update/latest", (c) => {
    return c.json({ data: latestUpdateJob() });
  });

  app.post("/api/update/plan", async (c) => {
    try {
      return c.json({
        data: UpdatePlanSchema.parse(await updateRunner.plan()),
      });
    } catch (error) {
      return c.json({ error: (error as Error).message }, 409);
    }
  });

  app.post("/api/update/preparations", async (c) => {
    const input = await parseJsonBody(c, UpdatePreparationRequestSchema);
    try {
      return c.json({ data: startPreparation(input) }, 202);
    } catch (error) {
      return c.json({ error: (error as Error).message }, 409);
    }
  });

  app.get("/api/update/preparations/:id", (c) => {
    const job = preparationJob(c.req.param("id"));
    if (!job) return c.json({ error: "preparation not found" }, 404);
    return c.json({ data: job });
  });

  app.post("/api/update/preparations/:id/cancel", (c) => {
    const job = cancelPreparation(c.req.param("id"));
    if (!job) return c.json({ error: "preparation not found" }, 404);
    return c.json({ data: job });
  });

  app.post("/api/update/operations", async (c) => {
    const request = await parseJsonBody(c, UpdateOperationSchema);
    if (preparingUpdate())
      return c.json({ error: "preparation is running" }, 409);
    try {
      return c.json(
        { data: updateRunner.start({ restart: request.restart }, request) },
        201,
      );
    } catch (error) {
      return c.json({ error: (error as Error).message }, 409);
    }
  });

  app.post("/api/update", async (c) => {
    if (managedLaunch)
      return c.json(
        { error: "Use the release launcher for managed updates" },
        409,
      );
    const body = await c.req.json().catch(() => ({}));
    const parsed = UpdateJobStartSchema.safeParse(body);
    if (preparingUpdate())
      return c.json({ error: "preparation is running" }, 409);
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    try {
      return c.json({ data: updateRunner.start(parsed.data) }, 201);
    } catch (error) {
      return c.json({ error: (error as Error).message }, 400);
    }
  });

  app.get("/api/update/jobs/:id", (c) => {
    const job = getUpdateJob(c.req.param("id"));
    if (!job) {
      return c.json({ error: "update job not found" }, 404);
    }
    return c.json({ data: job });
  });

  app.post("/api/update/jobs/:id/cancel", (c) => {
    const job = updateRunner.cancel(c.req.param("id"));
    if (!job) {
      return c.json({ error: "update job not found" }, 404);
    }
    return c.json({ data: job });
  });

  app.get("/api/update/jobs/:id/logs", (c) => {
    const job = getUpdateJob(c.req.param("id"));
    if (!job) {
      return c.json({ error: "update job not found" }, 404);
    }
    const lines = Number(c.req.query("lines") ?? "200");
    return c.json({
      data: tailUpdateLog(job.id, Number.isFinite(lines) ? lines : 200),
    });
  });
}
