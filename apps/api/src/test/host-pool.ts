import { writeFileSync } from "node:fs";

import {
  RESOURCES_FILE,
  resetResourcePoolsCache,
} from "../resources/repository.js";

export function seedHostPool(capacityBytes = 100): void {
  writeFileSync(
    RESOURCES_FILE,
    JSON.stringify([
      {
        id: "host",
        name: "Host",
        kind: "host",
        capacityBytes,
        reservedBytes: 0,
        autoCapacity: false,
        deviceRef: null,
      },
    ]),
  );
  resetResourcePoolsCache();
}
