import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildPostgresOptions } from "./index.js";

describe("@transmitracker/db smoke tests", () => {
  it("disables prepared statements for transaction profile (:6543)", () => {
    const opts = buildPostgresOptions({
      connectionString: "postgresql://postgres:pass@localhost:6543/postgres",
      profile: "transaction"
    });
    assert.equal(opts.prepare, false);
    assert.equal(opts.max, 1);
  });

  it("enables prepared statements for session profile (:5432)", () => {
    const opts = buildPostgresOptions({
      connectionString: "postgresql://postgres:pass@localhost:5432/postgres",
      profile: "session"
    });
    assert.equal(opts.prepare, true);
    assert.equal(opts.max, 5);
  });
});
