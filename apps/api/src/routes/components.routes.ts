import {
  HelpComponentSchema,
  HelpOperationSchema,
  HelpSettingsSchema,
  HelpTargetSchema,
} from "@arriero/core";
import type { Hono } from "hono";
import { z } from "zod";

import { HelpDelivery } from "../components/help.js";
import { cancelHelpJob, getHelpJob, startHelpJob } from "../components/jobs.js";
import { helpSettings, saveHelpSettings } from "../components/repository.js";
import { StaleHelpError } from "../engine-help/repository.js";
import { parseJsonBody } from "./validation.js";

export function registerComponentRoutes(
  app: Hono,
  delivery = new HelpDelivery(),
) {
  app.get("/api/components/help", (c) =>
    c.json({
      data: HelpComponentSchema.options.map((component) => ({
        component,
        settings: helpSettings(component),
      })),
    }),
  );
  app.put("/api/components/help/:component", async (c) => {
    const component = HelpComponentSchema.safeParse(c.req.param("component"));
    if (!component.success)
      return c.json({ error: "Unknown help component" }, 400);
    const settings = await parseJsonBody(c, HelpSettingsSchema);
    try {
      return c.json({ data: saveHelpSettings(component.data, settings) });
    } catch (error) {
      if (error instanceof z.ZodError)
        return c.json({ error: error.message }, 400);
      throw error;
    }
  });
  app.get("/api/components/help/status", async (c) => {
    const target = HelpTargetSchema.safeParse(c.req.query());
    if (!target.success) return c.json({ error: "Invalid installation" }, 400);
    try {
      return c.json({ data: await delivery.status(target.data) });
    } catch (error) {
      if (error instanceof StaleHelpError)
        return c.json({ error: error.message }, 410);
      throw error;
    }
  });
  app.post("/api/components/help/jobs", async (c) => {
    const operation = await parseJsonBody(c, HelpOperationSchema);
    return c.json({ data: startHelpJob(operation, delivery) }, 202);
  });
  app.get("/api/components/help/jobs/:id", (c) => {
    const job = getHelpJob(c.req.param("id"));
    return job ? c.json({ data: job }) : c.json({ error: "Unknown job" }, 404);
  });
  app.post("/api/components/help/jobs/:id/cancel", async (c) => {
    await parseJsonBody(c, z.strictObject({}));
    const job = cancelHelpJob(c.req.param("id"));
    return job ? c.json({ data: job }) : c.json({ error: "Unknown job" }, 404);
  });
}
