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
  private readonly deferred = new Map<
    string,
    { run: TRun; tree: LinuxShutdownTree | null }
  >();

  constructor(
    private readonly options: RunReconcilerOptions<TReason, TRun, TDefinition>,
  ) {}

  isDeferred(name: string): boolean {
    for (const { run } of this.deferred.values()) {
      if (this.options.definitionName(run) === name) return true;
    }
    return false;
  }

  reconcile(definitions: TDefinition[], quarantined = new Set<string>()) {
    const runs = this.options.listOpenRuns();
    this.deferred.clear();
    const summary = {
      checked: runs.length,
      adopted: 0,
      stale: 0,
      exited: 0,
      deferred: 0,
    };
    for (const run of runs) {
      const outcome = this.reconcileRun(run, definitions, quarantined);
      summary[outcome] += 1;
    }
    this.options.onSettled?.();
    return summary;
  }

  settleDeferred(definitions: TDefinition[], quarantined = new Set<string>()) {
    const runs = new Map(
      this.options.listOpenRuns().map((run) => [run.id, run]),
    );
    const pending = this.deferred.size;
    for (const [id, { run: previous }] of this.deferred) {
      const run = runs.get(id);
      if (
        !run ||
        run.pid !== previous.pid ||
        this.options.definitionName(run) !==
          this.options.definitionName(previous)
      ) {
        this.deferred.delete(id);
        continue;
      }
      this.reconcileRun(run, definitions, quarantined);
    }
    if (this.deferred.size !== pending) this.options.onSettled?.();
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

  private reconcileRun(
    run: TRun,
    definitions: TDefinition[],
    quarantined: Set<string>,
  ): RunOutcome {
    try {
      const open = this.recover(run);
      const outcome = this.settle(open, definitions, quarantined);
      if (outcome === "deferred") this.deferred.set(run.id, open);
      else this.deferred.delete(run.id);
      return outcome;
    } catch (error) {
      if (!run.shutdownTree) throw error;
      const previous = this.deferred.get(run.id);
      if (previous?.run.shutdownTree !== run.shutdownTree || previous.tree) {
        logger.warn(
          { err: error, runId: run.id },
          "Could not verify stopping process tree",
        );
      }
      this.deferred.set(run.id, { run, tree: null });
      return "deferred";
    }
  }

  private recover(run: TRun): OpenRun<TRun> {
    const pid = parsePidText(run.pid);
    if (!pid || !run.shutdownTree) return { run, pid, tree: null };
    const previous = this.deferred.get(run.id);
    const tree =
      previous?.tree && previous.run.shutdownTree === run.shutdownTree
        ? previous.tree
        : LinuxShutdownTree.restore(run.shutdownTree, pid);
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
