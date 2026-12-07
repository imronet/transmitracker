import type { Metadata } from "next";
import { ComingSoonPanel } from "@/components/coming-soon-panel";
import { requireAuthorizedOwner } from "@/lib/auth";

export const metadata: Metadata = {
  title: "Holidays"
};

export const dynamic = "force-dynamic";

export default async function HolidaysPlaceholderPage() {
  await requireAuthorizedOwner();

  return (
    <ComingSoonPanel
      section="Holidays"
      storyId="US-011"
      summary="Colombia holiday calendar inspection and manual holiday or Ciclovia override management will ship in US-011."
      plannedItems={[
        "Inspect computed Ley Emiliani, Easter-based, and Law 2578 dates.",
        "Add or remove manual holiday_overrides entries for special Bogota operating days.",
        "Override Ciclovia schedule behavior on exceptional dates."
      ]}
    />
  );
}
