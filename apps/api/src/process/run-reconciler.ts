import { logger } from "../logger.js";
import { startAsyncIntervalLoop } from "../utils/interval-loop.js";
import { LinuxShutdownTree } from "./linux-shutdown-tree.js";
import {
  isPidAlive,
  parsePidText,
  processCommandMatchesBinary,
} from "./pid.js";
import type { SupervisedRunPatch } from "./supervised-child.js";

const DEFERRED_RUN_INTERVAL_MS = 1_000;

type OpenRunRow<TReason extends string> = {
  id: string;
  pid: string | null;
  stopReason: TReason | "crash" | null;
  shutdownTree?: string | null;
};

type OpenRun<TRun> = {
  run: TRun;
  pid: number | null;
  tree: LinuxShutdownTree | null;
};

type ReconciledRunPatch<TReason extends string> = Omit<
  SupervisedRunPatch<TReason>,
  "status"
> & { status: "exited" | "stale" };

type RunOutcome = "adopted" | "stale" | "exited" | "deferred";

type RunReconcilerOptions<
  TReason extends string,
  TRun extends OpenRunRow<TReason>,
  TDefinition extends { name: string },
> = {
  listOpenRuns: () => TRun[];
  definitionName: (run: TRun) => string;
  launchedBinary: (
    run: TRun,
    definition: TDefinition | undefined,
  ) => string | undefined;
  adopt: (
    definition: TDefinition,
    run: TRun,
    pid: number,
    tree?: LinuxShutdownTree,
  ) => void;
  updateRun: (runId: string, patch: ReconciledRunPatch<TReason>) => void;
  onSettled?: () => void;
};

export class RunReconciler<
  TReason extends string,
  TRun extends OpenRunRow<TReason>,
  TDefinition extends { name: string },
> {
  private readonly deferred = new Map<string, OpenRun<TRun>>();

  constructor(
    private readonly options: RunReconcilerOptions<TReason, TRun, TDefinition>,
  ) {}

  reconcile(definitions: TDefinition[], quarantined = new Set<string>()) {
    const runs = this.options.listOpenRuns();
    const summary = {
      checked: runs.length,
      adopted: 0,
      stale: 0,
      exited: 0,
      deferred: 0,
    };
    for (const run of runs) {
      try {
        const open = this.recover(run);
        const outcome = this.settle(open, definitions, quarantined);
        if (outcome === "deferred") this.deferred.set(run.id, open);
        summary[outcome] += 1;
      } catch (error) {
        if (!run.shutdownTree) throw error;
        logger.warn(
          { err: error, runId: run.id },
          "Could not verify stopping process tree",
        );
        summary.deferred += 1;
      }
    }
    this.options.onSettled?.();
    return summary;
  }

  settleDeferred(definitions: TDefinition[], quarantined = new Set<string>()) {
    for (const [id, open] of this.deferred) {
      const outcome = this.settle(open, definitions, quarantined);
      if (outcome === "deferred") continue;
      this.deferred.delete(id);
      this.options.onSettled?.();
    }
  }

  startDeferredLoop(input: {
    listDefinitions: () => TDefinition[];
    listQuarantined: () => string[];
    onError: (error: unknown) => void;
  }): () => void {
    return startAsyncIntervalLoop(
      async () => {
        if (this.deferred.size === 0) return;
        this.settleDeferred(
          input.listDefinitions(),
          new Set(input.listQuarantined()),
        );
      },
      { intervalMs: DEFERRED_RUN_INTERVAL_MS, onError: input.onError },
    );
  }

  private recover(run: TRun): OpenRun<TRun> {
    const pid = parsePidText(run.pid);
    if (!pid || !run.shutdownTree) return { run, pid, tree: null };
    const tree = LinuxShutdownTree.restore(run.shutdownTree, pid);
    return { run, pid: tree && pid, tree };
  }

  private settle(
    { run, pid, tree }: OpenRun<TRun>,
    definitions: TDefinition[],
    quarantined: Set<string>,
  ): RunOutcome {
    if (!pid || !(tree ? tree.remaining() : isPidAlive(pid))) {
      this.options.updateRun(run.id, {
        pid: null,
        shutdownTree: null,
        status: "exited",
        stoppedAt: new Date().toISOString(),
        exitCode: null,
        stopReason: run.stopReason ?? "crash",
      });
      return "exited";
    }

    const name = this.options.definitionName(run);
    const definition = definitions.find((entry) => entry.name === name);
    if (tree) {
      if (!definition) return "deferred";
      this.options.adopt(definition, run, pid, tree);
      return "adopted";
    }

    const binary = this.options.launchedBinary(run, definition);
    if (binary && processCommandMatchesBinary(pid, binary)) {
      if (quarantined.has(name)) return "deferred";
      if (definition) {
        this.options.adopt(definition, run, pid);
        return "adopted";
      }
    }

    this.options.updateRun(run.id, { pid, status: "stale" });
    return "stale";
  }
}
