import { z } from "zod";

export const FeedbackKind = z.enum(["bug", "feature"]);
export type FeedbackKind = z.infer<typeof FeedbackKind>;
export const FeedbackStatus = z.enum(["open", "triaged", "resolved", "dismissed"]);
export type FeedbackStatus = z.infer<typeof FeedbackStatus>;

export const previousStatus = {
  triaged: "open",
  resolved: "triaged",
  dismissed: "triaged"
} as const;

export const FeedbackUpdate = z.object({
  id: z.string().uuid(),
  status: z.enum(["triaged", "resolved", "dismissed"])
}).strict();

// Keep the screen name without sending a commute identifier or URL parameters.
export function feedbackPathname(pathname: string): string {
  return pathname.replace(/[?#].*$/, "")
    .replace(/^\/commutes\/[^/]+\/(edit|simulator)$/, "/commutes/[id]/$1");
}

export const FeedbackMetadata = z.object({
  pathname: z.enum([
    "/", "/admin", "/holidays", "/calibration", "/commutes", "/commutes/new",
    "/commutes/[id]/edit", "/commutes/[id]/simulator"
  ]),
  version: z.string().max(48).regex(/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/),
  viewport: z.string().regex(/^[1-9]\d{0,4}x[1-9]\d{0,4}$/),
  locale: z.enum(["es", "en"]),
  theme: z.enum(["dark", "light"])
}).strict().refine((value) => new TextEncoder().encode(JSON.stringify(value)).length <= 512);

function reportText(min: number, max: number) {
  return z.string().max(max).trim().refine(
    (text) => Array.from(text).length >= min && !text.includes("\u0000")
  );
}

export const FeedbackSubmission = z.object({
  kind: FeedbackKind,
  title: reportText(3, 120),
  description: reportText(10, 2000),
  metadata: FeedbackMetadata
}).strict();
