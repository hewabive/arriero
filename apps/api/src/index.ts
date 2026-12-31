import { serve } from "@hono/node-server";

import { pruneMissingArgumentCatalogs } from "./arguments/repository.js";
import { config, updateBoot } from "./config.js";
import { managedLaunch, reportReady } from "./update/managed.js";
import { ServiceDrain } from "./update/drain.js";
import {
  activeIntervalPasses,
  pauseIntervalLoops,
} from "./utils/interval-loop.js";
import { modelScanBusy } from "./models/scan-runner.js";
import { initConfigStores } from "./config-store/registry.js";
import { untrackMachineStateFiles } from "./config-git/machine-state.js";
import { normalizeConfigFiles } from "./config-normalize.js";
import { migrate } from "./db/index.js";
import {
  adoptHfDownloadQueue,
  beginHfDownloadQueueShutdown,
  hfDownloadBusy,
  pauseHfDownloads,
} from "./hf/download-queue.js";
import { logger } from "./logger.js";
import {
  app,
  startApiProxyIdleMaintenanceLoop,
  startApiProxyRuntimeReconcileLoop,
} from "./http.js";
import { runMigrations } from "./migrations/index.js";
import { ensureConfigScaffold } from "./proxy/config-files.js";
import { apiProxyPendingResume } from "./proxy/pending-resume.js";
import { apiProxyInflight } from "./proxy/inflight.js";
import { apiProxyStats } from "./proxy/stats.js";
import {
  pruneApiProxyTraceHistory,
  startApiProxyTraceRetentionLoop,
} from "./proxy/traces-repository.js";
import { apiProxyStreamSessions } from "./proxy/stream-session.js";
import { collectApiProxyPipelineGraphWarnings } from "./proxy/pipeline-validation.js";
import {
  getApiProxyTarget,
  listApiProxyPipelines,
} from "./proxy/repository.js";
import { startMemoryAssessmentAutoLoop } from "./memory-assessment/auto-assess.js";
import { pruneMissingCachedModels } from "./models/cache-repository.js";
import { pruneMissingCachedSafetensorsModels } from "./models/safetensors-cache-repository.js";
import { listQuarantinedInstanceNames } from "./instances/config-files.js";
import { pruneManagedLogs, startLogRetentionLoop } from "./logs/retention.js";
import { listInstances } from "./instances/repository.js";
import { failInterruptedBenchmarkRuns } from "./benchmark/repository.js";
import { processRunReconciler } from "./process/reconcile.js";
import { pruneProcessRunHistory } from "./process/runs-repository.js";
import {
  listQuarantinedWebappNames,
  listWebappRecords,
} from "./webapps/config-files.js";
import { sweepWebappLeftovers } from "./webapps/paths.js";
import { webappRunReconciler } from "./webapps/reconcile.js";
import { pruneWebappRunHistory } from "./webapps/runs-repository.js";
import { autostartWebapps } from "./webapps/service.js";
import { webappSupervisor } from "./webapps/supervisor.js";
import { ensureResourcePoolsScaffold } from "./resources/repository.js";
import { augmentProcessPath } from "./system/path-repair.js";
import { sweepSourceCloneStaging } from "./sources/operations.js";
import { reconcileComponents } from "./components/help.js";
import { anyActiveJobs, shutdownActiveJobs } from "./jobs/registry.js";
import { prerequisiteInstallRunner } from "./prerequisites/install-runner.js";
import { supervisor } from "./process/supervisor.js";
import { initializeEnvironments } from "./envs/service.js";
import { nvidiaTelemetry } from "./nvidia/telemetry.js";
import { eventLoopMonitor } from "./system/event-loop.js";
import { systemMetricsRecorder } from "./system/metrics-history.js";
import {
  initSystemMetricsPersistence,
  startSystemMetricsRetentionLoop,
} from "./system/metrics-repository.js";
import { sweepWorkloadDatasetStaging } from "./workload/dataset-store.js";
import { startWorkloadIndexLoop } from "./workload/indexer.js";

function bootStep<T>(name: string, run: () => T): T | null {
  try {
    return run();
  } catch (error) {
    logger.error({ error }, `boot step failed: ${name}`);
    return null;
  }
}

async function bootStepAsync<T>(
  name: string,
  run: () => Promise<T>,
): Promise<T | null> {
  try {
    return await run();
  } catch (error) {
    logger.error({ error }, `boot step failed: ${name}`);
    return null;
  }
}

const repairedPathDirectories = augmentProcessPath();
if (repairedPathDirectories.length > 0) {
  logger.info(
    { directories: repairedPathDirectories },
    "appended well-known tool directories to PATH",
  );
}

migrate();
ensureConfigScaffold();
const quarantinedConfigStores = initConfigStores();
if (quarantinedConfigStores.length > 0) {
  logger.error(
    { failures: quarantinedConfigStores },
    "configuration files quarantined at boot; fix them and POST /api/config/reload to recover without a restart",
  );
}
const { applied: appliedMigrations, confirmed: migrationsConfirmed } =
  runMigrations();
const normalizedConfigFiles = bootStep("normalize config files", () =>
  normalizeConfigFiles(managedLaunch),
);
const untrackedMachineState = await untrackMachineStateFiles();
const systemMetricsPersistence = initSystemMetricsPersistence(
  systemMetricsRecorder,
  {
    onError: (error) =>
      logger.error({ error }, "system metrics history write failed"),
  },
);
eventLoopMonitor.enable();
eventLoopMonitor.onStall((stall) =>
  logger.warn(
    {
      durationMs: Math.round(stall.durationMs),
      verdict: stall.verdict,
      signals: stall.signals,
      culprits: stall.culprits.map(
        (culprit) => `${culprit.label} ${Math.round(culprit.durationMs)}ms`,
      ),
    },
    "event loop stall detected",
  ),
);
systemMetricsRecorder.start();
const seededResourcePools = bootStep("scaffold resource pools", () =>
  ensureResourcePoolsScaffold(),
);
const environments = bootStep("initialize environments", () =>
  initializeEnvironments(),
);
const sweptComponentStaging = bootStep("reconcile components", () =>
  reconcileComponents(),
);
const sweptSourceCloneStaging = bootStep("sweep source clone staging", () =>
  sweepSourceCloneStaging(),
);
const prunedArgumentCatalogs = pruneMissingArgumentCatalogs();
const prunedModelCache = bootStep("prune missing cached models", () =>
  pruneMissingCachedModels(),
);
const prunedSafetensorsCache = bootStep(
  "prune missing cached safetensors models",
  () => pruneMissingCachedSafetensorsModels(),
);
const reconciliation = bootStep("reconcile process runs", () =>
  processRunReconciler.reconcile(
    listInstances(),
    new Set(listQuarantinedInstanceNames()),
  ),
);
const prunedProcessRuns = pruneProcessRunHistory();
const webappReconciliation = bootStep("reconcile webapp runs", () =>
  webappRunReconciler.reconcile(
    listWebappRecords(),
    new Set(listQuarantinedWebappNames()),
  ),
);
const prunedWebappRuns = pruneWebappRunHistory();
const sweptWebappTrash = bootStep("sweep webapp data leftovers", () =>
  sweepWebappLeftovers(),
);
const failedBenchmarkRuns = bootStep("fail interrupted benchmark runs", () =>
  failInterruptedBenchmarkRuns(),
);
const prunedTraceHistory = pruneApiProxyTraceHistory();
bootStep("sweep workload dataset staging", () => sweepWorkloadDatasetStaging());
const prunedManagedLogs = await bootStepAsync("prune managed logs", () =>
  pruneManagedLogs(),
);
const seededStatsTraces = apiProxyStats.seedFromHistory();
const pendingResume = bootStep("adopt pending stream sessions", () =>
  apiProxyPendingResume.adopt(),
);
if (pendingResume && pendingResume.adopted > 0) {
  logger.info(
    { adopted: pendingResume.adopted },
    "pending stream sessions adopted for resume",
  );
  void pendingResume.verified.then(() => {
    logger.info(
      { remaining: apiProxyPendingResume.size() },
      "pending stream sessions verified against llama-server",
    );
  });
}

const hfDownloadQueue = bootStep("adopt hf download queue", () =>
  adoptHfDownloadQueue(),
);

bootStep("check proxy pipeline graphs", () => {
  for (const warning of collectApiProxyPipelineGraphWarnings({
    pipelines: listApiProxyPipelines(),
    hasTarget: (id) => Boolean(getApiProxyTarget(id)),
  })) {
    logger.warn(warning, "api proxy pipeline graph is invalid");
  }
});

let accepting = !managedLaunch;
const drain = new ServiceDrain({
  pause() {
    pauseIntervalLoops(true);
    pauseHfDownloads(true);
    return Promise.all([autostart, pendingResume?.verified]);
  },
  resume() {
    if (shutdownStarted) return;
    pauseIntervalLoops(false);
    pauseHfDownloads(false);
  },
  busy: () => {
    const busy: string[] = [];
    if (apiProxyInflight.activeCount() || apiProxyStreamSessions.size())
      busy.push("proxy");
    if (anyActiveJobs() || hfDownloadBusy()) busy.push("jobs");
    if (modelScanBusy()) busy.push("model scan");
    if (activeIntervalPasses()) busy.push("maintenance");
    if (prerequisiteInstallRunner.isRunning()) busy.push("prerequisites");
    return busy;
  },
});
let admit!: () => void;
const admitted = new Promise<void>((resolve) => {
  admit = resolve;
});
const server = serve(
  {
    fetch: (request, env) =>
      accepting
        ? managedLaunch
          ? drain.fetch(
              env.outgoing,
              () => app.fetch(request, env),
              request.method === "GET" &&
                /^\/api\/(system\/metrics\/stream|instances\/[^/]+\/events)$/.test(
                  new URL(request.url).pathname,
                ),
            )
          : app.fetch(request, env)
        : new Response("Release activation in progress", {
            status: 503,
            headers: { "Retry-After": "2" },
          }),
    hostname: config.host,
    port: config.port,
  },
  (info) => {
    if (
      migrationsConfirmed &&
      quarantinedConfigStores.length === 0 &&
      normalizedConfigFiles !== null &&
      (!managedLaunch ||
        (reconciliation !== null &&
          webappReconciliation !== null &&
          environments !== null))
    ) {
      updateBoot.confirm();
      if (managedLaunch) {
        if (!updateBoot.current()) throw new Error("Unverified manager boot");
        reportReady(
          updateBoot.bootId,
          () => {
            accepting = true;
            admit();
          },
          drain,
        );
      }
    } else if (managedLaunch) {
      throw new Error("Required startup checks failed during activation");
    }
    logger.info(
      {
        address: info.address,
        port: info.port,
        appliedMigrations,
        quarantinedConfigStores,
        normalizedConfigFiles,
        untrackedMachineState,
        reconciliation,
        prunedProcessRuns,
        webappReconciliation,
        prunedWebappRuns,
        sweptWebappTrash,
        failedBenchmarkRuns,
        prunedTraceHistory,
        prunedManagedLogs,
        seededStatsTraces,
        systemMetricsPersistence,
        prunedArgumentCatalogs,
        prunedModelCache,
        prunedSafetensorsCache,
        seededResourcePools,
        environments,
        sweptSourceCloneStaging,
        sweptComponentStaging,
        hfDownloadQueue,
      },
      "arriero api listening",
    );
  },
);

if (managedLaunch) await admitted;

const autostart = autostartWebapps()
  .then((autostarted) => {
    if (autostarted.started > 0 || autostarted.failed > 0) {
      logger.info({ autostarted }, "webapp autostart finished");
    }
  })
  .catch((error) => {
    logger.error({ error }, "webapp autostart failed");
  });

const stopDeferredProcessRuns = processRunReconciler.startDeferredLoop({
  listDefinitions: listInstances,
  listQuarantined: listQuarantinedInstanceNames,
  onError: (error) =>
    logger.error({ error }, "deferred process run pass failed"),
});

const stopDeferredWebappRuns = webappRunReconciler.startDeferredLoop({
  listDefinitions: listWebappRecords,
  listQuarantined: listQuarantinedWebappNames,
  onError: (error) =>
    logger.error({ error }, "deferred webapp run pass failed"),
});

const stopApiProxyIdleMaintenance = startApiProxyIdleMaintenanceLoop({
  onError: (error) =>
    logger.error({ error }, "api proxy idle maintenance pass failed"),
});

const stopApiProxyRuntimeReconcile = startApiProxyRuntimeReconcileLoop({
  onError: (error) =>
    logger.error({ error }, "api proxy runtime reconcile pass failed"),
});

const stopApiProxyTraceRetention = startApiProxyTraceRetentionLoop({
  onError: (error) =>
    logger.error({ error }, "api proxy trace retention prune failed"),
});

const stopSystemMetricsRetention = startSystemMetricsRetentionLoop({
  onError: (error) =>
    logger.error({ error }, "system metrics retention prune failed"),
});

const stopLogRetention = startLogRetentionLoop({
  onError: (error) => logger.error({ error }, "log retention prune failed"),
});

const stopWorkloadIndex = startWorkloadIndexLoop({
  onError: (error) => logger.error({ error }, "workload index pass failed"),
});

const stopMemoryAssessmentAuto = startMemoryAssessmentAutoLoop({
  onError: (error) =>
    logger.error({ error }, "memory assessment auto pass failed"),
});

type ForceClosableServer = typeof server & {
  closeAllConnections?: () => void;
  closeIdleConnections?: () => void;
};

function closeServer(timeoutMs = 1_500) {
  return new Promise<void>((resolveDone, reject) => {
    let settled = false;
    const forceTimer = setTimeout(
      () => {
        (server as ForceClosableServer).closeAllConnections?.();
      },
      Math.min(500, timeoutMs),
    );
    const timeout = setTimeout(() => {
      finish();
    }, timeoutMs);

    function finish(error?: Error) {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(forceTimer);
      clearTimeout(timeout);
      if (error) {
        reject(error);
        return;
      }
      resolveDone();
    }

    server.close((error?: Error) => {
      finish(error);
    });
    (server as ForceClosableServer).closeIdleConnections?.();
  });
}

let shutdownStarted = false;

async function shutdown(signal: NodeJS.Signals) {
  if (shutdownStarted) {
    logger.warn({ signal }, "shutdown already in progress");
    return;
  }

  shutdownStarted = true;
  logger.info({ signal }, "arriero api shutting down");

  try {
    const resumeSessions = apiProxyStreamSessions.beginPersist();
    const persisted = apiProxyPendingResume.persist(
      config.shutdown.stopManagedOnExit ? [] : resumeSessions,
    );
    if (persisted > 0) {
      logger.info(
        { persisted },
        "in-flight stream sessions persisted for resume",
      );
    }
    stopDeferredProcessRuns();
    stopDeferredWebappRuns();
    stopApiProxyIdleMaintenance();
    stopApiProxyRuntimeReconcile();
    stopApiProxyTraceRetention();
    stopSystemMetricsRetention();
    stopLogRetention();
    stopMemoryAssessmentAuto();
    stopWorkloadIndex();
    systemMetricsRecorder.stop();
    await closeServer();
    logger.info("http server closed");
    beginHfDownloadQueueShutdown();
    await prerequisiteInstallRunner.cancel().catch((error) => {
      logger.error({ error }, "prerequisite installation shutdown failed");
    });
    const stoppedJobs = await shutdownActiveJobs(config.shutdown.timeoutMs);
    if (stoppedJobs > 0) {
      logger.info(
        { stopped: stoppedJobs },
        "background jobs stopped during shutdown",
      );
    }

    if (config.shutdown.stopManagedOnExit) {
      const [result, webappResult] = await Promise.all([
        supervisor.shutdownAll(config.shutdown.timeoutMs),
        webappSupervisor.shutdownAll(config.shutdown.timeoutMs),
      ]);
      logger.info(
        { result },
        "managed llama-server processes stopped during shutdown",
      );
      logger.info(
        { result: webappResult },
        "managed webapp processes stopped during shutdown",
      );
    } else {
      logger.info(
        "managed llama-server shutdown disabled; processes will be reconciled as stale on next start",
      );
    }
  } catch (error) {
    process.exitCode = 1;
    logger.error({ error }, "shutdown failed");
  } finally {
    nvidiaTelemetry.close();
    process.exit(process.exitCode ?? 0);
  }
}

process.once("SIGINT", (signal) => {
  void shutdown(signal);
});

process.once("SIGTERM", (signal) => {
  void shutdown(signal);
});
