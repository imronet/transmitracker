import { redirect } from "next/navigation";
import { getAuthorizedUserState } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function UnauthorizedPage() {
  const auth = await getAuthorizedUserState();

  if (auth.status === "unauthenticated") {
    redirect("/login");
  }

  if (auth.status === "authorized") {
    redirect("/");
  }

  redirect("/request-access");
}
