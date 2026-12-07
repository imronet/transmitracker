import type { ReactNode } from "react";
import { AppShell } from "@/components/app-shell";
import { requireAuthorizedOwner } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function AuthenticatedAppLayout({
  children
}: {
  children: ReactNode;
}) {
  const { user } = await requireAuthorizedOwner();

  return <AppShell userEmail={user.email ?? "authorized-owner"}>{children}</AppShell>;
}
