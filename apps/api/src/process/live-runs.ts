import { isPidAlive } from "./pid.js";
import { listOpenProcessRuns, type ProcessRun } from "./runs-repository.js";

export type LiveOpenProcessRun = { run: ProcessRun; pid: number };

function livePid(run: ProcessRun) {
  const pid = Number(run.pid);
  return pid > 0 && Number.isSafeInteger(pid) && isPidAlive(pid) ? pid : null;
}

export function listProtectedProcessRuns(): ProcessRun[] {
  return listOpenProcessRuns().filter(
    (run) => run.shutdownTree !== null || livePid(run) !== null,
  );
}

export function listLiveOpenProcessRuns(): LiveOpenProcessRun[] {
  return listOpenProcessRuns().flatMap((run) => {
    const pid = livePid(run);
    return pid ? [{ run, pid }] : [];
  });
}
