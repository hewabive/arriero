import {
  HelpComponentSchema,
  HelpComparisonRequestSchema,
  HelpInspectSchema,
  HelpEditionIdSchema,
  HelpOperationSchema,
  HelpSettingsSchema,
  HelpTargetSchema,
  HelpTransitionCheckSchema,
} from "@arriero/core";
import type { Hono } from "hono";
import { z } from "zod";

import { ConfigBusyError } from "../config-git/busy.js";
import { redactGitOutput } from "../git/process.js";
import { HelpDelivery } from "../components/help.js";
import { withComponentLock } from "../components/lock.js";
import {
  cancelHelpJob,
  getHelpJob,
  latestHelpJob,
  startHelpJob,
} from "../components/jobs.js";
import { helpSettings, saveHelpSettings } from "../components/repository.js";
import { StaleHelpError } from "../engine-help/repository.js";
import { canonicalJsonDigest } from "../utils/canonical-json.js";
import { parseJsonBody } from "./validation.js";

export function registerComponentRoutes(
  app: Hono,
  delivery = new HelpDelivery(),
) {
  app.get("/api/components/help", (c) =>
    c.json({
      data: HelpComponentSchema.options.map((component) => {
        const settings = helpSettings(component);
        return { component, settings, revision: canonicalJsonDigest(settings) };
      }),
    }),
  );
  app.post("/api/components/help/:component/inspect", async (c) => {
    const component = HelpComponentSchema.safeParse(c.req.param("component"));
    if (!component.success)
      return c.json({ error: "Unknown help component" }, 400);
    const { origin } = await parseJsonBody(c, HelpInspectSchema);
    try {
      return c.json({
        data: await delivery.inspectRepository(
          component.data,
          origin,
          c.req.raw.signal,
        ),
      });
    } catch (error) {
      if (error instanceof ConfigBusyError) throw error;
      return c.json(
        {
          error: redactGitOutput(
            error instanceof Error
              ? error.message
              : "Cannot inspect repository",
          ).slice(0, 1024),
        },
        400,
      );
    }
  });
  app.put("/api/components/help/:component", async (c) => {
    const component = HelpComponentSchema.safeParse(c.req.param("component"));
    if (!component.success)
      return c.json({ error: "Unknown help component" }, 400);
    const settings = await parseJsonBody(c, HelpSettingsSchema);
    const expected = c.req.header("If-Match");
    if (
      expected &&
      expected !==
        JSON.stringify(canonicalJsonDigest(helpSettings(component.data)))
    )
      return c.json(
        { error: "Source settings changed. Refresh before saving." },
        412,
      );
    try {
      return c.json({ data: saveHelpSettings(component.data, settings) });
    } catch (error) {
      if (error instanceof z.ZodError)
        return c.json({ error: error.message }, 400);
      throw error;
    }
  });
  app.get("/api/components/help/:component/installations", async (c) => {
    const component = HelpComponentSchema.safeParse(c.req.param("component"));
    if (!component.success)
      return c.json({ error: "Unknown help component" }, 400);
    return c.json({ data: await delivery.installations(component.data) });
  });
  app.on(
    ["GET", "POST"],
    "/api/components/help/:component/transition",
    async (c) => {
      const component = HelpComponentSchema.safeParse(c.req.param("component"));
      if (!component.success)
        return c.json({ error: "Unknown help component" }, 400);
      const check =
        c.req.method === "POST"
          ? await parseJsonBody(c, HelpTransitionCheckSchema)
          : undefined;
      try {
        const data = await delivery.transition(
          component.data,
          c.req.raw.signal,
          check,
        );
        return c.json({ data }, 200, { "Cache-Control": "no-store" });
      } catch (error) {
        if (error instanceof ConfigBusyError) throw error;
        if (error instanceof StaleHelpError)
          return c.json(
            {
              error:
                "Help settings or bundled edition changed. Reopen the preview.",
            },
            412,
          );
        return c.json(
          {
            error: redactGitOutput(
              error instanceof Error
                ? error.message
                : "Cannot inspect help transition",
            ).slice(0, 1024),
          },
          400,
        );
      }
    },
  );
  app.get("/api/components/help/:component/editions", (c) => {
    const component = HelpComponentSchema.safeParse(c.req.param("component"));
    if (!component.success)
      return c.json({ error: "Unknown help component" }, 400);
    return c.json({ data: delivery.copies(component.data) });
  });
  app.delete("/api/components/help/:component/editions/:edition", async (c) => {
    const component = HelpComponentSchema.safeParse(c.req.param("component"));
    const id = HelpEditionIdSchema.safeParse(c.req.param("edition"));
    if (!component.success || !id.success)
      return c.json({ error: "Invalid help edition" }, 400);
    try {
      return c.json({ data: await delivery.remove(component.data, id.data) });
    } catch (error) {
      if (error instanceof StaleHelpError)
        return c.json({ error: error.message }, 410);
      throw error;
    }
  });
  app.get("/api/components/help/:component/latest", (c) => {
    const component = HelpComponentSchema.safeParse(c.req.param("component"));
    if (!component.success)
      return c.json({ error: "Unknown help component" }, 400);
    return c.json({ data: latestHelpJob(component.data) });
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
  app.post("/api/components/help/compare", async (c) => {
    const input = await parseJsonBody(c, HelpComparisonRequestSchema);
    try {
      return c.json({
        data: await withComponentLock("llama.cpp", () =>
          delivery.compare(input),
        ),
      });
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
