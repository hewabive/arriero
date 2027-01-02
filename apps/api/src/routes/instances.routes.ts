import {
  isActiveProcessStatus,
  type InstanceInstallations,
  MemoryAssessmentBindRequestSchema,
  InstanceCreateSchema,
  InstancePreflightPreviewSchema,
  InstanceUpdateSchema,
  type Instance,
  type InstanceKind,
  type InstanceMemoryDraw,
  type RpcWorkerRef,
} from "@arriero/core";
import type { Hono } from "hono";

import {
  definitionProblem,
  listEngineDefinitions,
  withEnginePort,
} from "../instances/engine-definitions.js";
import { admitInstanceDraw } from "../resources/ledger.js";
import { getMemoryPool } from "../resources/repository.js";
import { captureMeasuredBaseline } from "../memory-assessment/measured.js";
import {
  bindMemoryAssessmentToInstance,
  buildMemoryAssessmentReport,
  evaluateInstanceMemoryAssessment,
} from "../memory-assessment/service.js";

import {
  InstanceConfigValidationError,
  InstanceNameConflictError,
  createInstance,
  getInstance,
  listInstances,
  updateInstance,
} from "../instances/repository.js";
import { InstanceRenameBlockedError } from "../instances/rename.js";
import { instanceResourceProfiles } from "../instances/resource-profile.js";
import { validateInstanceRpcWorkers } from "../instances/validation.js";
import { getPathCatalogEntry } from "../path-catalog/repository.js";
import { getInstanceHealthSummary } from "../process/health-summary.js";
import {
  instanceCudaDevicesDisabled,
  summarizeInstanceLog,
} from "../process/log-summary.js";
import { tailInstanceLog } from "../process/logs.js";
import { validateInstanceStartPreflight } from "../process/preflight.js";
import { identifyInstallation } from "../engine-installation/identity.js";
import { parseLaunchSnapshot } from "../process/launch-snapshot.js";
import { latestProcessRun } from "../process/runs-repository.js";
import { instanceReasoningProfile } from "../instances/reasoning-profile.js";
import { deleteManagedInstance } from "../process/managed-lifecycle.js";
import {
  InstanceLifecycleConflictError,
  supervisor,
} from "../process/supervisor.js";
import { parseJsonBody } from "./validation.js";

function resolveInstancePathRefs(instance: Instance): Instance {
  const binaryRef = instance.binaryPathRefId
    ? getPathCatalogEntry(instance.binaryPathRefId)
    : null;

  return {
    ...instance,
    binaryPath: binaryRef?.path ?? instance.binaryPath,
  };
}

function validateInstancePathRefs(input: {
  binaryPathRefId?: string | null | undefined;
  kind?: InstanceKind | undefined;
}) {
  if (input.binaryPathRefId) {
    const entry = getPathCatalogEntry(input.binaryPathRefId);
    if (!entry) return "binary path catalog entry not found";
    if (entry.kind !== "binary") return "binary path reference is not a binary";
    if (input.kind && entry.engineKind && entry.engineKind !== input.kind) {
      return `binary is tagged for ${entry.engineKind}, not ${input.kind}`;
    }
  }
  return null;
}

function validateInstanceMemoryRefs(input: {
  memory?: InstanceMemoryDraw[] | undefined;
}) {
  for (const draw of input.memory ?? []) {
    if (!getMemoryPool(draw.poolId)) {
      return `memory pool not found: ${draw.poolId}`;
    }
  }
  return null;
}

function validateInstanceRefs(input: {
  binaryPathRefId?: string | null | undefined;
  kind?: InstanceKind | undefined;
  memory?: InstanceMemoryDraw[] | undefined;
  rpcWorkers?: RpcWorkerRef[] | undefined;
}) {
  return (
    validateInstancePathRefs(input) ??
    validateInstanceMemoryRefs(input) ??
    validateInstanceRpcWorkers(input)
  );
}

export function registerInstanceRoutes(app: Hono) {
  app.get("/api/engine-definitions", (c) =>
    c.json({ data: listEngineDefinitions() }),
  );
  app.get("/api/instances", (c) => {
    return c.json({ data: listInstances() });
  });

  app.get("/api/instances/resource-profiles", (c) => {
    return c.json({ data: instanceResourceProfiles(listInstances()) });
  });

  app.get("/api/instances/health-summary", async (c) => {
    const instances = listInstances();
    return c.json({
      data: await Promise.all(
        instances.map((instance) =>
          getInstanceHealthSummary(instance, { peers: instances }),
        ),
      ),
    });
  });

  app.post("/api/instances", async (c) => {
    const body = await parseJsonBody(c, InstanceCreateSchema);
    const refError = validateInstanceRefs(body) ?? definitionProblem(body);
    if (refError) {
      return c.json({ error: refError }, 400);
    }
    try {
      return c.json({ data: createInstance(body) }, 201);
    } catch (error) {
      if (error instanceof InstanceNameConflictError) {
        return c.json({ error: error.message }, 409);
      }
      if (error instanceof InstanceConfigValidationError) {
        return c.json({ error: error.details }, 400);
      }
      throw error;
    }
  });

  app.post("/api/instances/preflight", async (c) => {
    const body = await parseJsonBody(c, InstancePreflightPreviewSchema);
    const refError = validateInstanceRefs(body);
    if (refError) {
      return c.json({ error: refError }, 400);
    }

    const preview = withEnginePort(body);
    const instance = resolveInstancePathRefs({
      ...preview,
      name: preview.name ?? "preview",
      binaryPath: "",
      status: "stopped",
      pid: null,
    });
    return c.json({
      data: await validateInstanceStartPreflight(instance, {
        peers: listInstances(),
        allowActiveSelfPort: Boolean(preview.name),
        capacityAdmission: admitInstanceDraw(instance.memory, {
          excludeInstanceIds: [instance.name],
        }),
      }),
    });
  });

  app.get("/api/instances/:id", (c) => {
    const instance = getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "instance not found" }, 404);
    }
    return c.json({ data: instance });
  });

  app.get("/api/instances/:id/installation", async (c) => {
    const instance = getInstance(c.req.param("id"));
    if (!instance) return c.json({ error: "instance not found" }, 404);
    const selected = await identifyInstallation(
      instance.kind,
      instance.binaryPath,
    );
    const run = latestProcessRun(instance.name);
    const data: InstanceInstallations = {
      selected,
      running:
        run && !run.stoppedAt && isActiveProcessStatus(run.status)
          ? (parseLaunchSnapshot(run.launchSnapshot)?.installation ?? null)
          : null,
    };
    return c.json({ data });
  });

  app.get("/api/instances/:id/runtime", (c) => {
    const instance = getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "instance not found" }, 404);
    }

    const latestRun = latestProcessRun(instance.name);
    const fallbackPid = latestRun?.pid ? Number(latestRun.pid) : null;
    const stopReason = latestRun?.stopReason ?? null;
    const state = supervisor.getState(instance.name);
    return c.json({
      data: state
        ? { ...state, stopReason }
        : {
            instanceId: instance.name,
            pid:
              fallbackPid && Number.isFinite(fallbackPid) ? fallbackPid : null,
            status: latestRun?.status ?? instance.status,
            startedAt: latestRun?.startedAt ?? null,
            stoppedAt: latestRun?.stoppedAt ?? null,
            exitCode:
              latestRun?.exitCode === null || latestRun?.exitCode === undefined
                ? null
                : Number(latestRun.exitCode),
            logPath: latestRun?.logPath ?? null,
            rawLogPath: latestRun?.rawLogPath ?? null,
            stopReason,
          },
    });
  });

  app.get("/api/instances/:id/preflight", async (c) => {
    const instance = getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "instance not found" }, 404);
    }

    return c.json({
      data: await validateInstanceStartPreflight(instance, {
        peers: listInstances(),
        allowActiveSelfPort: true,
        capacityAdmission: admitInstanceDraw(instance.memory, {
          excludeInstanceIds: [instance.name],
        }),
      }),
    });
  });

  app.get("/api/instances/:id/reasoning-profile", (c) => {
    const instance = getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "instance not found" }, 404);
    }

    return c.json({ data: instanceReasoningProfile(instance.name) });
  });

  app.get("/api/instances/:id/health-summary", async (c) => {
    const instance = getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "instance not found" }, 404);
    }

    return c.json({
      data: await getInstanceHealthSummary(instance, {
        peers: listInstances(),
      }),
    });
  });

  app.post("/api/instances/:id/memory-assessment", async (c) => {
    const instance = getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "instance not found" }, 404);
    }
    const body = await parseJsonBody(c, MemoryAssessmentBindRequestSchema);
    try {
      return c.json({
        data: bindMemoryAssessmentToInstance(body.assessmentId, instance.name),
      });
    } catch (error) {
      return c.json({ error: (error as Error).message }, 409);
    }
  });

  app.post("/api/instances/:id/memory-assessment/measure", async (c) => {
    const instance = getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "instance not found" }, 404);
    }
    const health = await getInstanceHealthSummary(instance, {
      peers: listInstances(),
    });
    const result = await captureMeasuredBaseline({ instance, health });
    if (!result.ok) {
      return c.json({ error: result.reason }, 409);
    }
    return c.json({
      data:
        evaluateInstanceMemoryAssessment(instance, {
          runId: latestProcessRun(instance.name)?.id ?? null,
        }) ?? null,
    });
  });

  app.get("/api/instances/:id/memory-assessment/report", async (c) => {
    const instance = getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "instance not found" }, 404);
    }
    const health = await getInstanceHealthSummary(instance, {
      peers: listInstances(),
    });
    return c.json({ data: buildMemoryAssessmentReport(instance, health) });
  });

  app.get("/api/instances/:id/logs", (c) => {
    const instance = getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "instance not found" }, 404);
    }

    const lines = Number(c.req.query("lines") ?? "200");
    const source = c.req.query("source") === "raw" ? "raw" : "filtered";
    return c.json({
      data: tailInstanceLog({
        instanceId: instance.name,
        runtime: supervisor.getState(instance.name),
        lines: Number.isFinite(lines) ? lines : 200,
        source,
      }),
    });
  });

  app.get("/api/instances/:id/status-summary", async (c) => {
    const instance = getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "instance not found" }, 404);
    }

    return c.json({
      data: await summarizeInstanceLog({
        instanceId: instance.name,
        kind: instance.kind,
        runtime: supervisor.getState(instance.name),
        cudaDevicesDisabled: instanceCudaDevicesDisabled(instance),
      }),
    });
  });

  app.patch("/api/instances/:id", async (c) => {
    const body = await parseJsonBody(c, InstanceUpdateSchema);
    const current = getInstance(c.req.param("id"));
    const refError =
      validateInstanceRefs({
        ...body,
        kind: current?.kind,
      }) ?? (current ? definitionProblem({ ...current, ...body }) : null);
    if (refError) {
      return c.json({ error: refError }, 400);
    }
    try {
      const instance = updateInstance(c.req.param("id"), body);
      if (!instance) {
        return c.json({ error: "instance not found" }, 404);
      }
      return c.json({ data: instance });
    } catch (error) {
      if (
        error instanceof InstanceNameConflictError ||
        error instanceof InstanceRenameBlockedError
      ) {
        return c.json({ error: error.message }, 409);
      }
      if (error instanceof InstanceConfigValidationError) {
        return c.json({ error: error.details }, 400);
      }
      throw error;
    }
  });

  app.delete("/api/instances/:id", async (c) => {
    try {
      const deleted = await deleteManagedInstance(c.req.param("id"));
      return c.json({ data: { deleted } }, deleted ? 200 : 404);
    } catch (error) {
      if (error instanceof InstanceLifecycleConflictError) {
        return c.json({ error: error.message }, 409);
      }
      throw error;
    }
  });
}
