import {
  instanceIdFromEndpointId,
  type ApiProxyTargetRecord,
} from "@arriero/core";

import { externalTargetEndpointId } from "./external-target.js";
import { apiProxyInflight } from "./inflight.js";
import { getApiProxyTarget } from "./repository.js";
import { serveTargetInstanceId } from "./serve-target-id.js";

export function apiProxyTargetInstanceName(
  targetId: string,
  target: Pick<ApiProxyTargetRecord, "endpointId"> | null,
): string | null {
  if (target) {
    return instanceIdFromEndpointId(target.endpointId);
  }
  const servedInstanceId = serveTargetInstanceId(targetId);
  if (servedInstanceId !== null) {
    return servedInstanceId;
  }
  const endpointId = externalTargetEndpointId(targetId);
  return endpointId ? instanceIdFromEndpointId(endpointId) : null;
}

export function activeInstanceRequests(instanceNames: Set<string>): string[] {
  return [...apiProxyInflight.activeTargetIds()].filter((targetId) => {
    const name = apiProxyTargetInstanceName(
      targetId,
      getApiProxyTarget(targetId),
    );
    return name !== null && instanceNames.has(name);
  });
}
