import type { Metadata } from "next";
import { ComingSoonPanel } from "@/components/coming-soon-panel";
import { requireAuthorizedOwner } from "@/lib/auth";

export const metadata: Metadata = {
  title: "Commutes"
};

export const dynamic = "force-dynamic";

export default async function CommutesPlaceholderPage() {
  await requireAuthorizedOwner();

  return (
    <ComingSoonPanel
      section="Commutes"
      storyId="US-010"
      summary="Commute rule configuration, multi-leg route and stop selection from synced GTFS patterns, target arrival clocks, and active weekday masks will ship in US-010."
      plannedItems={[
        "Create, edit, enable, and disable personal commute definitions.",
        "Compose walk, transit, and transfer legs against synced tracked routes and stops.",
        "Configure safety margins, skewness parameters, and active days masks."
      ]}
    />
  );
}
