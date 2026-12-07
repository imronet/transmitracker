import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getOwnerAuthState } from "@/lib/auth";

export const metadata: Metadata = {
  title: "Access Denied"
};

export const dynamic = "force-dynamic";

export default async function UnauthorizedPage() {
  const auth = await getOwnerAuthState();

  if (auth.status === "unauthenticated") {
    redirect("/login");
  }

  if (auth.status === "authorized") {
    redirect("/");
  }

  const email = auth.user.email ?? "Unknown account";

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-[#000000] px-4 py-12">
      <div className="w-full max-w-md rounded-xl border border-rose-900/70 bg-[#111111] p-6 sm:p-8">
        <div className="flex items-center gap-2.5">
          <span
            aria-hidden="true"
            className="inline-block h-2.5 w-2.5 rounded-full bg-rose-500"
          />
          <p className="font-mono text-xs uppercase tracking-[0.18em] text-rose-400">
            Access Denied
          </p>
        </div>

        <h1 className="mt-3 text-xl font-semibold tracking-tight text-[#F5F5F5]">
          Account not authorized
        </h1>

        <p className="mt-3 text-sm leading-relaxed text-[#A1A1AA]">
          This TransMiTracker instance is locked to a single owner account enforced by database
          Row-Level Security. No application records are exposed to unauthorized sessions.
        </p>

        <div className="mt-5 rounded-lg border border-[#262626] bg-[#000000] px-4 py-3">
          <p className="font-mono text-[11px] uppercase tracking-wider text-[#71717A]">
            Signed-in account
          </p>
          <p className="mt-1 break-all font-mono text-sm text-[#EDE9DD]">{email}</p>
        </div>

        {auth.reason === "rpc_error" ? (
          <p className="mt-4 text-xs text-amber-400">
            Owner verification check could not be completed. Confirm database migration
            0005_whoami_rpc.sql has been applied.
          </p>
        ) : null}

        <form action="/auth/signout" method="post" className="mt-6">
          <button
            type="submit"
            className="w-full rounded-lg border border-[#323232] bg-[#18181B] px-4 py-2.5 text-sm font-medium text-[#EDE9DD] transition hover:border-[#52525B] hover:bg-[#27272A] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-500"
          >
            Sign out
          </button>
        </form>
      </div>
    </main>
  );
}
