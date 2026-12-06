import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CORE_VERSION, createServiceHealth, ServiceHealthSchema } from "./index.js";

describe("@transmitracker/core smoke tests", () => {
  it("exports CORE_VERSION and builds a valid ServiceHealth payload", () => {
    assert.equal(CORE_VERSION, "0.1.0");
    const health = createServiceHealth("core-smoke");
    const parsed = ServiceHealthSchema.parse(health);
    assert.equal(parsed.status, "ok");
    assert.equal(parsed.service, "core-smoke");
  });
});
