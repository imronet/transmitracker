"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

interface NavItem {
  href: string;
  label: string;
  shortLabel: string;
  icon: "overview" | "commutes" | "holidays" | "calibration";
}

const NAV_ITEMS: readonly NavItem[] = [
  { href: "/", label: "Overview", shortLabel: "Overview", icon: "overview" },
  { href: "/commutes", label: "Commutes", shortLabel: "Commutes", icon: "commutes" },
  { href: "/holidays", label: "Holidays", shortLabel: "Holidays", icon: "holidays" },
  { href: "/calibration", label: "Calibration", shortLabel: "Calibrate", icon: "calibration" }
];

function NavIcon({ kind }: { kind: NavItem["icon"] }) {
  switch (kind) {
    case "overview":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
          <rect x="3" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" />
        </svg>
      );
    case "commutes":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
          <circle cx="6" cy="18" r="2.5" />
          <circle cx="18" cy="6" r="2.5" />
          <path d="M8.5 18H14a4 4 0 0 0 4-4V8.5" />
          <path d="M6 15.5V10a4 4 0 0 1 4-4h5.5" />
        </svg>
      );
    case "holidays":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
          <rect x="3" y="5" width="18" height="16" rx="2" />
          <path d="M3 10h18" />
          <path d="M8 3v4" />
          <path d="M16 3v4" />
        </svg>
      );
    case "calibration":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
          <path d="M3 17l5-5 4 4 9-9" />
          <path d="M15 7h6v6" />
        </svg>
      );
  }
}

function isRouteActive(pathname: string, href: string): boolean {
  if (href === "/") {
    return pathname === "/";
  }
  return pathname === href || pathname.startsWith(`${href}/`);
}

interface AppShellProps {
  userEmail: string;
  children: ReactNode;
}

export function AppShell({ userEmail, children }: AppShellProps) {
  const pathname = usePathname();

  return (
    <div className="min-h-screen bg-[#000000] text-[#EDE9DD]">
      {/* Desktop Sidebar */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-[#262626] bg-[#0A0A0A] md:flex">
        <div className="flex items-center gap-3 border-b border-[#262626] px-5 py-4">
          <div className="flex h-8 w-8 items-center justify-center rounded-md border border-[#262626] bg-[#000000]">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="4" y="5" width="16" height="3" rx="1" fill="#EDE9DD" />
              <rect x="10.5" y="8" width="3" height="11" rx="1" fill="#EDE9DD" />
              <circle cx="6.5" cy="17" r="1.75" fill="#10B981" />
            </svg>
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold tracking-tight text-[#F5F5F5]">
              TransMiTracker
            </p>
            <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-[#71717A]">
              Bogota / UTC-5
            </p>
          </div>
        </div>

        <nav aria-label="Primary" className="flex-1 space-y-1 px-3 py-4">
          {NAV_ITEMS.map((item) => {
            const active = isRouteActive(pathname, item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={`flex items-center justify-between rounded-lg border px-3 py-2.5 text-sm transition ${
                  active
                    ? "border-[#2E2E2E] bg-[#141414] font-medium text-[#F5F5F5]"
                    : "border-transparent text-[#A1A1AA] hover:border-[#1F1F1F] hover:bg-[#111111] hover:text-[#EDE9DD]"
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <NavIcon kind={item.icon} />
                  <span>{item.label}</span>
                </span>
                {active ? (
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 rounded-full bg-emerald-400"
                  />
                ) : null}
              </Link>
            );
          })}
        </nav>

        <div className="border-t border-[#262626] p-4">
          <p className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
            Authorized Owner
          </p>
          <p className="mt-1 truncate font-mono text-xs text-[#A1A1AA]" title={userEmail}>
            {userEmail}
          </p>
          <form action="/auth/signout" method="post" className="mt-3">
            <button
              type="submit"
              className="w-full rounded-md border border-[#262626] bg-[#111111] px-3 py-1.5 font-mono text-xs text-[#A1A1AA] transition hover:border-[#3F3F46] hover:text-[#F5F5F5]"
            >
              Sign out
            </button>
          </form>
        </div>
      </aside>

      {/* Mobile Top Bar */}
      <header className="sticky top-0 z-30 border-b border-[#262626] bg-[#000000]/95 backdrop-blur md:hidden pt-[env(safe-area-inset-top)]">
        <div className="flex items-center justify-between px-4 py-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center rounded-md border border-[#262626] bg-[#111111]">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <rect x="4" y="5" width="16" height="3" rx="1" fill="#EDE9DD" />
                <rect x="10.5" y="8" width="3" height="11" rx="1" fill="#EDE9DD" />
                <circle cx="6.5" cy="17" r="1.75" fill="#10B981" />
              </svg>
            </div>
            <div>
              <p className="text-sm font-semibold leading-none tracking-tight text-[#F5F5F5]">
                TransMiTracker
              </p>
              <p className="mt-0.5 font-mono text-[10px] text-[#71717A]">UTC-5</p>
            </div>
          </div>

          <form action="/auth/signout" method="post">
            <button
              type="submit"
              className="rounded-md border border-[#262626] bg-[#111111] px-2.5 py-1 font-mono text-[11px] text-[#A1A1AA] transition hover:border-[#3F3F46] hover:text-[#F5F5F5]"
            >
              Sign out
            </button>
          </form>
        </div>
      </header>

      {/* Main Content */}
      <div className="md:pl-60">
        <main className="mx-auto max-w-5xl px-4 py-6 pb-[calc(5.25rem+env(safe-area-inset-bottom))] sm:px-6 md:py-8 md:pb-12">
          {children}
        </main>
      </div>

      {/* Mobile Bottom Navigation */}
      <nav
        aria-label="Mobile Navigation"
        className="fixed inset-x-0 bottom-0 z-30 border-t border-[#262626] bg-[#0A0A0A]/95 backdrop-blur md:hidden pb-[env(safe-area-inset-bottom)]"
      >
        <div className="grid grid-cols-4">
          {NAV_ITEMS.map((item) => {
            const active = isRouteActive(pathname, item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={`flex flex-col items-center justify-center gap-1 py-2.5 text-[11px] transition ${
                  active ? "text-[#F5F5F5]" : "text-[#71717A] hover:text-[#A1A1AA]"
                }`}
              >
                <span
                  className={`flex h-6 w-6 items-center justify-center rounded-md ${
                    active ? "bg-[#1A1A1A] text-emerald-400" : ""
                  }`}
                >
                  <NavIcon kind={item.icon} />
                </span>
                <span className={active ? "font-medium" : ""}>{item.shortLabel}</span>
              </Link>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
