import assert from "node:assert/strict";
import test from "node:test";
import {
  FeedbackSubmission,
  FeedbackUpdate,
  feedbackPathname,
  previousStatus
} from "../dist/lib/feedback.js";
import { WEB_VERSION } from "../dist/lib/version.js";

const id = "11111111-1111-4111-8111-111111111111";
const metadata = {
  pathname: "/commutes",
  version: WEB_VERSION,
  viewport: "390x844",
  locale: "es",
  theme: "dark"
};
const report = { kind: "bug", title: "Map", description: "Map is blank.", metadata };

test("feedback accepts both kinds, trims text and rejects invalid lengths and privileged fields", () => {
  assert.equal(FeedbackSubmission.parse({ ...report, title: " Map " }).title, "Map");
  FeedbackSubmission.parse({
    ...report, kind: "feature", title: "a".repeat(120), description: "a".repeat(2000)
  });
  for (const invalid of [
    { kind: "other" }, { title: " ab " }, { title: "a".repeat(121) },
    { description: " ".repeat(20) }, { description: "123456789" },
    { description: "a".repeat(2001) }, { description: "Map is blank.\u0000" },
    { user_id: id }, { status: "resolved" }, { updated_at: "today" }
  ]) {
    assert.equal(FeedbackSubmission.safeParse({ ...report, ...invalid }).success, false);
  }
});

test("feedback captures only known screens and bounded, non-sensitive metadata", () => {
  const pathname = feedbackPathname(`/commutes/${id}/edit?token=secret#fragment`);
  assert.equal(pathname, "/commutes/[id]/edit");
  assert.equal(feedbackPathname("/admin?status=open"), "/admin");
  FeedbackSubmission.parse({ ...report, metadata: { ...metadata, pathname, locale: "en", theme: "light" } });
  for (const invalid of [
    { pathname: "https://example.test" }, { pathname: "/?token=secret" },
    { pathname: `/commutes/${id}/edit` }, { pathname: "/admin#secret" },
    { locale: "fr" }, { theme: "system" }, { viewport: "0x1" }, { viewport: "1x123456" },
    { version: "1".repeat(513) }, { cookie: "private" }, { extra: "x".repeat(4096) }
  ]) {
    assert.equal(FeedbackSubmission.safeParse({
      ...report, metadata: { ...metadata, ...invalid }
    }).success, false);
  }
});

test("owner actions accept only report IDs and the three forward transitions", () => {
  assert.deepEqual(previousStatus, { triaged: "open", resolved: "triaged", dismissed: "triaged" });
  for (const status of Object.keys(previousStatus)) FeedbackUpdate.parse({ id, status });
  for (const payload of [
    { id: "invalid", status: "triaged" }, { id, status: "open" },
    { id, status: "deleted" }, { id, status: "resolved", title: "Modified" }
  ]) {
    assert.equal(FeedbackUpdate.safeParse(payload).success, false);
  }
});
