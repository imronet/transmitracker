import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getWorkerHeartbeat } from "./index.js";

describe("@transmitracker/worker smoke tests", () => {
  it("produces a valid worker heartbeat", () => {
    const heartbeat = getWorkerHeartbeat();
    assert.equal(heartbeat.status, "ok");
    assert.equal(heartbeat.service, "worker");
  });
});
