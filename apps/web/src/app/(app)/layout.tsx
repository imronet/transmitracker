import type { ReactNode } from "react";
import { AppShell } from "@/components/app-shell";
import { requireAuthorizedUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function AuthenticatedAppLayout({
  children
}: {
  children: ReactNode;
}) {
  const { user, isOwner } = await requireAuthorizedUser();

  return (
    <AppShell userEmail={user.email ?? "authorized-user"} isOwner={isOwner}>
      {children}
    </AppShell>
  );
}
