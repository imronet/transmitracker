import { createServiceHealth, type ServiceHealth } from "@transmitracker/core";

export function getWorkerHeartbeat(): ServiceHealth {
  return createServiceHealth("worker");
}

function main(): void {
  const heartbeat = getWorkerHeartbeat();
  console.log(JSON.stringify(heartbeat));
}

const isMainModule =
  process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isMainModule) {
  main();
}
