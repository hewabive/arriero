import {
  ArgumentDefaultsSchema,
  LLAMA_CPP_SOURCE_ID,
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
import {
  generatedHelpChangedLines,
  generatedHelpDiff,
  getLlamaHelpSourceReport,
} from "../arguments/docs-source.js";
import { getLlamaArgumentDocsSyncReport } from "../arguments/docs-sync.js";
import { engineArgumentReferenceSummaries } from "../arguments/engine-reference.js";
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

  app.get("/api/engine-args/help-sources", (c) => c.json({ data: [] }));

  app.on(
    "GET",
    [
      "/api/engine-args/help-sources/:engineId",
      "/api/engine-args/help-sources/:engineId/diff",
    ],
    async (c) => {
      const id = c.req.param("engineId");
      if (id === "vllm" || id === "sglang")
        return c.json(
          {
            error:
              "Python source comparisons moved to the help publisher. Use publisher.py inventory and prepare.",
          },
          410,
        );
      if (id !== LLAMA_CPP_SOURCE_ID)
        return c.json({ error: "Unknown engine help source" }, 400);
      try {
        return c.json({
          data: c.req.path.endsWith("/diff")
            ? { diff: generatedHelpDiff() }
            : await getLlamaHelpSourceReport(),
        });
      } catch (error) {
        return c.json({ error: (error as Error).message }, 400);
      }
    },
  );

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
