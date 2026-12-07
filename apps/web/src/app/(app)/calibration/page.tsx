import type { Metadata } from "next";
import { ComingSoonPanel } from "@/components/coming-soon-panel";
import { requireAuthorizedOwner } from "@/lib/auth";

export const metadata: Metadata = {
  title: "Calibration"
};

export const dynamic = "force-dynamic";

export default async function CalibrationPlaceholderPage() {
  await requireAuthorizedOwner();

  return (
    <ComingSoonPanel
      section="Calibration"
      storyId="US-011"
      summary="Live departure countdowns, EWMA/MAD leg calibration telemetry, recent trip observations, and alert delivery history will ship in US-011."
      plannedItems={[
        "Review per-leg EWMA bias, robust MAD sigma, and rolling P85 statistics.",
        "Inspect accepted, clamped, and outlier leg observations by day group and hour bucket.",
        "Review recent notification_outbox alerts and delivery states."
      ]}
    />
  );
}
