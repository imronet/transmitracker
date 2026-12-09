import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ACCESS_REQUEST_NOTE_MAX_LENGTH,
  AccessRequestSubmissionSchema,
  AdminReviewRequestSchema,
  AdminUpdateUserSchema,
  canUpdateAuthorizedUserStatus,
  evaluateCommuteQuota,
  resolveAccessPortalViewState
} from "../dist/lib/access-portal.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");

function listSourceFilesRecursive(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listSourceFilesRecursive(full));
    } else if (entry.isFile() && /\.(ts|tsx|js|mjs)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe("US-022 Invite Portal, Owner /admin Guard, Quotas & Consumer Separation", () => {
  it("resolves /request-access UI states deterministically for form, pending, rejected, suspended, and rpc_error", () => {
    assert.equal(
      resolveAccessPortalViewState({ authReason: "not_authorized", requestStatus: null }),
      "form"
    );
    assert.equal(
      resolveAccessPortalViewState({ authReason: "not_authorized", requestStatus: "pending" }),
      "pending"
    );
    assert.equal(
      resolveAccessPortalViewState({ authReason: "not_authorized", requestStatus: "rejected" }),
      "rejected"
    );
    assert.equal(
      resolveAccessPortalViewState({ authReason: "suspended", requestStatus: "approved" }),
      "suspended"
    );
    assert.equal(
      resolveAccessPortalViewState({ authReason: "rpc_error", requestStatus: null }),
      "rpc_error"
    );
  });

  it("validates access request inputs, admin review/user schemas, owner self-suspension guard, and quota boundaries", () => {
    const validReq = AccessRequestSubmissionSchema.safeParse({
      displayName: "  Camila Gomez  ",
      note: "  Ruta NQS todos los dias  "
    });
    assert.equal(validReq.success, true);
    if (validReq.success) {
      assert.equal(validReq.data.displayName, "Camila Gomez");
      assert.equal(validReq.data.note, "Ruta NQS todos los dias");
    }

    const tooLongNote = AccessRequestSubmissionSchema.safeParse({
      displayName: "Camila",
      note: "x".repeat(ACCESS_REQUEST_NOTE_MAX_LENGTH + 1)
    });
    assert.equal(tooLongNote.success, false);

    const validReview = AdminReviewRequestSchema.safeParse({
      requestId: "11111111-1111-4111-8111-111111111111",
      decision: "approved",
      maxCommutes: 7
    });
    assert.equal(validReview.success, true);

    const invalidQuota = AdminReviewRequestSchema.safeParse({
      requestId: "11111111-1111-4111-8111-111111111111",
      decision: "approved",
      maxCommutes: 0
    });
    assert.equal(invalidQuota.success, false);

    const validUserUpdate = AdminUpdateUserSchema.safeParse({
      userId: "22222222-2222-4222-8222-222222222222",
      status: "suspended",
      maxCommutes: 5
    });
    assert.equal(validUserUpdate.success, true);

    // Owner cannot suspend themselves, but can update own quota while active and can suspend others
    assert.equal(
      canUpdateAuthorizedUserStatus("owner-1", "owner-1", "suspended"),
      false
    );
    assert.equal(
      canUpdateAuthorizedUserStatus("owner-1", "owner-1", "active"),
      true
    );
    assert.equal(
      canUpdateAuthorizedUserStatus("owner-1", "member-2", "suspended"),
      true
    );

    // Quota evaluation boundaries
    assert.deepEqual(evaluateCommuteQuota(2, 5), {
      used: 2,
      max: 5,
      remaining: 3,
      reached: false
    });
    assert.deepEqual(evaluateCommuteQuota(5, 5), {
      used: 5,
      max: 5,
      remaining: 0,
      reached: true
    });
    assert.deepEqual(evaluateCommuteQuota(7, 5), {
      used: 7,
      max: 5,
      remaining: 0,
      reached: true
    });
  });

  it("enforces /admin owner guard, owner-only Admin nav item, clean consumer Overview, and zero service-role key in apps/web", () => {
    const adminPageSource = fs.readFileSync(
      path.join(WEB_ROOT, "src", "app", "(app)", "admin", "page.tsx"),
      "utf8"
    );
    assert.match(adminPageSource, /await requireOwner\(\)/);
    assert.match(adminPageSource, /worker_heartbeats/);
    assert.match(adminPageSource, /gtfs_snapshots/);
    assert.match(adminPageSource, /gtfsrt_leg_telemetry/);

    const adminActionsSource = fs.readFileSync(
      path.join(WEB_ROOT, "src", "app", "actions", "admin.ts"),
      "utf8"
    );
    assert.match(adminActionsSource, /await requireOwnerApi\(\)/);
    assert.match(adminActionsSource, /review_access_request/);
    assert.match(adminActionsSource, /canUpdateAuthorizedUserStatus/);

    const shellSource = fs.readFileSync(
      path.join(WEB_ROOT, "src", "components", "app-shell.tsx"),
      "utf8"
    );
    assert.match(shellSource, /isOwner\s*\?\s*\[\.\.\.BASE_NAV_ITEMS,\s*OWNER_ADMIN_NAV_ITEM\]/);

    const overviewSource = fs.readFileSync(
      path.join(WEB_ROOT, "src", "app", "(app)", "page.tsx"),
      "utf8"
    );
    assert.equal(
      overviewSource.includes("worker_heartbeats"),
      false,
      "Overview must not query or display worker_heartbeats"
    );
    assert.equal(
      overviewSource.includes("gtfs_snapshots"),
      false,
      "Overview must not query or display gtfs_snapshots"
    );
    assert.equal(
      overviewSource.includes("workerHealthTitle"),
      false,
      "Overview must not render workerHealthTitle ops card"
    );

    const requestAccessSource = fs.readFileSync(
      path.join(WEB_ROOT, "src", "app", "request-access", "page.tsx"),
      "utf8"
    );
    assert.match(requestAccessSource, /resolveAccessPortalViewState/);
    assert.match(requestAccessSource, /href="\/privacy"/);
    assert.match(requestAccessSource, /action="\/auth\/signout"/);

    // Strictly zero SUPABASE_SERVICE_ROLE_KEY references anywhere in apps/web/src
    const webSourceFiles = listSourceFilesRecursive(path.join(WEB_ROOT, "src"));
    for (const filePath of webSourceFiles) {
      const content = fs.readFileSync(filePath, "utf8");
      assert.equal(
        content.includes("SUPABASE_SERVICE_ROLE_KEY"),
        false,
        `Prohibited SUPABASE_SERVICE_ROLE_KEY reference found in ${filePath}`
      );
    }
  });
});
