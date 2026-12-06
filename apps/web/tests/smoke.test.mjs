import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServiceHealth, ServiceHealthSchema } from "@transmitracker/core";

describe("@transmitracker/web smoke tests", () => {
  it("builds a valid health payload for the web plane", () => {
    const payload = createServiceHealth("web");
    const parsed = ServiceHealthSchema.parse(payload);
    assert.equal(parsed.status, "ok");
    assert.equal(parsed.service, "web");
  });
});
