import {
  ArgumentDefaultsSchema,
  engineDescriptor,
  InstanceKindSchema,
  HelpSelectionChangeSchema,
  HelpComponentSchema,
  HelpTargetSchema,
  HelpEditionIdSchema,
} from "@arriero/core";
import type { Hono, Context } from "hono";

import { getArgumentCatalogAsync } from "../arguments/catalog.js";
import {
  getArgumentDefaults,
  saveArgumentDefaults,
} from "../arguments/defaults-repository.js";
import { generatedHelpChangedLines } from "../arguments/docs-source.js";
import { getLlamaArgumentDocsSyncReport } from "../arguments/docs-sync.js";
import { engineArgumentReferenceSummaries } from "../arguments/engine-reference.js";
import {
  getEngineHelpSourceAdapter,
  listEngineHelpSourceAdapters,
} from "../arguments/help-source-adapters.js";
import { helpSettings } from "../components/repository.js";
import { ConfigBusyError } from "../config-git/busy.js";
import { HelpRepository, StaleHelpError } from "../engine-help/repository.js";
import { parseJsonBody } from "./validation.js";

function helpError(c: Context, error: unknown) {
  return c.json(
    { error: (error as Error).message },
    error instanceof StaleHelpError
      ? 410
      : error instanceof ConfigBusyError
        ? 409
        : 400,
  );
}

function helpRequest(c: Context) {
  const query = c.req.query();
  const component = HelpComponentSchema.parse(
    c.req.param("engineId") ?? "llama.cpp",
  );
  const edition =
    query.edition === undefined
      ? null
      : HelpEditionIdSchema.parse(query.edition);
  const target =
    query.refId === undefined &&
    query.kind === undefined &&
    query.fingerprint === undefined
      ? null
      : HelpTargetSchema.parse({
          kind: query.kind,
          refId: query.refId,
          fingerprint: query.fingerprint,
        });
  return { component, edition, target };
}

export function registerArgumentRoutes(app: Hono, help = new HelpRepository()) {
  app.get("/api/llama-args", async (c) => {
    const kindParsed = InstanceKindSchema.safeParse(
      c.req.query("kind") ?? "llama-server",
    );
    if (!kindParsed.success) {
      return c.json(
        { error: `unknown instance kind: ${c.req.query("kind")}` },
        400,
      );
    }
    const parserId = engineDescriptor(kindParsed.data).preflight
      .argumentCatalogParser;
    if (parserId === "none" || kindParsed.data === "rpc-worker") {
      return c.json(
        { error: `no argument catalog for instance kind ${kindParsed.data}` },
        400,
      );
    }
    try {
      const catalog = await getArgumentCatalogAsync(c.req.query("binaryPath"), {
        refresh: c.req.query("refresh") === "true",
        parserId,
        docs: false,
      });
      return c.json({
        data: await help.forInstallation(
          catalog,
          kindParsed.data,
          c.req.query("refId"),
        ),
      });
    } catch (error) {
      return helpError(c, error);
    }
  });

  app.put("/api/engine-args/selection", async (c) => {
    const change = await parseJsonBody(c, HelpSelectionChangeSchema);
    try {
      return c.json({ data: await help.change(change) });
    } catch (error) {
      return helpError(c, error);
    }
  });

  async function reference(c: Context) {
    try {
      const { component, edition, target } = helpRequest(c);
      return c.json({ data: await help.reference(component, edition, target) });
    } catch (error) {
      return helpError(c, error);
    }
  }

  function article(c: Context) {
    try {
      const { component, edition, target } = helpRequest(c);
      return c.json({
        data: help.article(
          component,
          edition,
          target,
          c.req.param("primaryName")!,
        ),
      });
    } catch (error) {
      return helpError(c, error);
    }
  }

  app.get("/api/llama-args/reference", reference);
  app.get("/api/llama-args/docs/:primaryName", article);

  app.get("/api/llama-args/docs-sync", async (c) => {
    try {
      return c.json({
        data: await getLlamaArgumentDocsSyncReport(),
      });
    } catch (error) {
      return c.json({ error: (error as Error).message }, 400);
    }
  });

  app.get("/api/llama-args/docs-sync/diff", (c) => {
    try {
      return c.json({ data: { diff: generatedHelpChangedLines() } });
    } catch (error) {
      return c.json({ error: (error as Error).message }, 400);
    }
  });

  app.get("/api/engine-args/help-sources", async (c) => {
    try {
      return c.json({
        data: await Promise.all(
          listEngineHelpSourceAdapters()
            .filter((adapter) => !adapter.coveredByDriftReport)
            .map((adapter) => adapter.sync()),
        ),
      });
    } catch (error) {
      return c.json({ error: (error as Error).message }, 400);
    }
  });

  app.get("/api/engine-args/help-sources/:engineId", async (c) => {
    try {
      const adapter = getEngineHelpSourceAdapter(c.req.param("engineId"));
      return c.json({ data: await adapter.sync() });
    } catch (error) {
      return c.json({ error: (error as Error).message }, 400);
    }
  });

  app.get("/api/engine-args/help-sources/:engineId/diff", async (c) => {
    try {
      const adapter = getEngineHelpSourceAdapter(c.req.param("engineId"));
      return c.json({ data: { diff: await adapter.diff() } });
    } catch (error) {
      return c.json({ error: (error as Error).message }, 400);
    }
  });

  app.get("/api/engine-args/references", (c) => {
    return c.json({
      data: engineArgumentReferenceSummaries((id) => {
        const component = HelpComponentSchema.safeParse(id);
        return !component.success || helpSettings(component.data).enabled;
      }),
    });
  });

  app.get("/api/engine-args/:engineId/reference", reference);
  app.get("/api/engine-args/:engineId/docs/:primaryName", article);

  app.get("/api/llama-args/defaults", (c) => {
    return c.json({ data: getArgumentDefaults() });
  });

  app.put("/api/llama-args/defaults", async (c) => {
    const body = await parseJsonBody(c, ArgumentDefaultsSchema);
    return c.json({ data: saveArgumentDefaults(body) });
  });
}
