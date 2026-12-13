"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useRef, useState, type ReactNode } from "react";
import { FeedbackDialog } from "@/components/feedback-dialog";
import { LocaleToggle } from "@/components/locale-toggle";
import { ThemeToggle } from "@/components/theme-toggle";
import type { TranslationKey } from "@/lib/i18n";
import { useLocale } from "@/lib/i18n/locale-context";
import { APP_NAME, RELEASE_STAGE_LABEL, WEB_VERSION_LABEL } from "@/lib/version";

interface NavItem {
  href: string;
  labelKey: TranslationKey;
  shortLabelKey: TranslationKey;
  icon: "overview" | "commutes" | "holidays" | "calibration" | "admin";
}

const BASE_NAV_ITEMS: readonly NavItem[] = [
  { href: "/", labelKey: "nav.overview", shortLabelKey: "nav.overviewShort", icon: "overview" },
  {
    href: "/commutes",
    labelKey: "nav.commutes",
    shortLabelKey: "nav.commutesShort",
    icon: "commutes"
  },
  {
    href: "/holidays",
    labelKey: "nav.holidays",
    shortLabelKey: "nav.holidaysShort",
    icon: "holidays"
  },
  {
    href: "/calibration",
    labelKey: "nav.calibration",
    shortLabelKey: "nav.calibrationShort",
    icon: "calibration"
  }
];

const OWNER_ADMIN_NAV_ITEM: NavItem = {
  href: "/admin",
  labelKey: "nav.admin",
  shortLabelKey: "nav.adminShort",
  icon: "admin"
};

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
    case "admin":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
          <path d="M12 3l7 3v5c0 5-3 8.5-7 10-4-1.5-7-5-7-10V6l7-3z" />
          <path d="M9.5 12l1.8 1.8 3.7-3.8" />
        </svg>
      );
  }
}

function BrandMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="4" y="5" width="16" height="3" rx="1" fill="currentColor" />
      <rect x="10.5" y="8" width="3" height="11" rx="1" fill="currentColor" />
      <circle cx="6.5" cy="17" r="2" fill="var(--tm-crimson)" />
      <circle cx="17.5" cy="17" r="1.5" fill="var(--tl-emerald)" />
    </svg>
  );
}

function isRouteActive(pathname: string, href: string): boolean {
  if (href === "/") {
    return pathname === "/";
  }
  return pathname === href || pathname.startsWith(`${href}/`);
}

interface AppShellProps {
  userEmail: string;
  isOwner?: boolean;
  children: ReactNode;
}

export function AppShell({ userEmail, isOwner = false, children }: AppShellProps) {
  const pathname = usePathname();
  const { t } = useLocale();
  const shell = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const feedbackButton = (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={t("feedback.trigger")}
      title={t("feedback.trigger")}
      onClick={(event) => {
        trigger.current = event.currentTarget;
        setFeedbackOpen(true);
      }}
      className="inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md text-muted hover:bg-elevated hover:text-ink-strong md:w-full md:justify-start md:px-3 md:text-sm"
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
        <path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2Z" />
        <path d="M7 9h10M7 13h6" />
      </svg>
      <span className="hidden md:inline">{t("feedback.trigger")}</span>
    </button>
  );
  const navItems: readonly NavItem[] = isOwner
    ? [...BASE_NAV_ITEMS, OWNER_ADMIN_NAV_ITEM]
    : BASE_NAV_ITEMS;

  return (
    <div ref={shell} className="min-h-screen bg-canvas text-ink">
      <FeedbackDialog
        open={feedbackOpen}
        onClose={() => setFeedbackOpen(false)}
        backgroundRoot={shell}
        triggerRef={trigger}
        pathname={pathname}
      />
      {/* Desktop Sidebar */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col overflow-y-auto border-r border-line bg-subtle md:flex">
        <div className="space-y-3 border-b border-line px-4 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-line bg-surface text-ink-strong">
              <BrandMark size={18} />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-semibold leading-tight tracking-tight text-ink-strong">
                {APP_NAME}
              </p>
              <p className="mt-0.5 font-mono text-[10px] uppercase tracking-[0.16em] text-faint">
                {t("shell.timezone")}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <LocaleToggle compact />
            <ThemeToggle compact />
          </div>
        </div>

        <nav aria-label={t("nav.primaryLabel")} className="flex-1 space-y-1 px-3 py-4">
          {navItems.map((item) => {
            const active = isRouteActive(pathname, item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={`flex items-center justify-between rounded-lg border px-3 py-2.5 text-sm transition ${
                  active
                    ? "border-line-strong bg-surface font-medium text-ink-strong"
                    : "border-transparent text-muted hover:border-line-subtle hover:bg-elevated hover:text-ink"
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <NavIcon kind={item.icon} />
                  <span>{t(item.labelKey)}</span>
                </span>
                {active ? (
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 rounded-full bg-crimson"
                  />
                ) : null}
              </Link>
            );
          })}
        </nav>

        <div className="px-3 pb-2">{feedbackButton}</div>
        <div className="border-t border-line p-4">
          <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
            {isOwner ? t("shell.authorizedOwner") : t("shell.authorizedMember")}
          </p>
          <p className="mt-1 truncate font-mono text-xs text-muted" title={userEmail}>
            {userEmail}
          </p>
          <form action="/auth/signout" method="post" className="mt-3">
            <button
              type="submit"
              className="w-full rounded-md border border-line bg-surface px-3 py-1.5 font-mono text-xs text-muted transition hover:border-line-strong hover:bg-elevated hover:text-ink-strong"
            >
              {t("shell.signOut")}
            </button>
          </form>
          <div className="mt-3 space-y-1.5 border-t border-line-subtle pt-2.5 font-mono text-[10px] tabular-nums text-faint">
            <div className="flex items-center justify-between gap-2">
              <span>{WEB_VERSION_LABEL}</span>
              {RELEASE_STAGE_LABEL ? (
                <span className="rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-amber-ink">
                  {RELEASE_STAGE_LABEL}
                </span>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-2 text-[10px]">
              <Link
                href="/privacy"
                className="text-muted underline decoration-line underline-offset-4 hover:text-ink-strong"
              >
                {t("footer.privacy")}
              </Link>
              <a
                href="https://github.com/imronet/transmitracker"
                target="_blank"
                rel="noopener noreferrer"
                className="text-muted underline decoration-line underline-offset-4 hover:text-ink-strong"
              >
                {t("footer.openSource")}
              </a>
            </div>
            <p className="text-[9px] uppercase tracking-[0.14em] text-faint">
              C.A.R.D.S. / Mythic Signal 02
            </p>
          </div>
        </div>
      </aside>

      {/* Mobile Top Bar */}
      <header className="sticky top-0 z-30 border-b border-line bg-nav backdrop-blur md:hidden pt-[env(safe-area-inset-top)]">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-line bg-surface text-ink-strong">
              <BrandMark size={16} />
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold leading-none tracking-tight text-ink-strong">
                {APP_NAME}
              </p>
              <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10px] tabular-nums text-faint">
                <span className="truncate">UTC-5 / {WEB_VERSION_LABEL}</span>
                {RELEASE_STAGE_LABEL ? (
                  <span className="shrink-0 rounded border border-amber-border bg-amber-bg px-1 py-px text-[8px] font-semibold uppercase tracking-wider text-amber-ink">
                    {RELEASE_STAGE_LABEL}
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {feedbackButton}
            <LocaleToggle compact />
            <ThemeToggle compact />
            <form action="/auth/signout" method="post">
              <button
                type="submit"
                className="inline-flex min-h-[44px] items-center rounded-md border border-line bg-surface px-2.5 py-1.5 font-mono text-[11px] text-muted transition hover:border-line-strong hover:bg-elevated hover:text-ink-strong"
              >
                {t("shell.signOut")}
              </button>
            </form>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <div className="md:pl-60">
        <main className="mx-auto max-w-5xl px-4 py-6 pb-[calc(5.25rem+env(safe-area-inset-bottom))] sm:px-6 md:py-8 md:pb-12">
          {children}
          <footer className="mt-8 flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle pt-4 font-mono text-[10px] text-faint md:hidden">
            <Link
              href="/privacy"
              className="text-muted underline decoration-line underline-offset-4 hover:text-ink-strong"
            >
              {t("footer.privacy")}
            </Link>
            <a
              href="https://github.com/imronet/transmitracker"
              target="_blank"
              rel="noopener noreferrer"
              className="text-muted underline decoration-line underline-offset-4 hover:text-ink-strong"
            >
              {t("footer.openSource")}
            </a>
          </footer>
        </main>
      </div>

      {/* Mobile Bottom Navigation */}
      <nav
        aria-label={t("nav.mobileLabel")}
        className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-nav backdrop-blur md:hidden pb-[env(safe-area-inset-bottom)]"
      >
        <div className={isOwner ? "grid grid-cols-5" : "grid grid-cols-4"}>
          {navItems.map((item) => {
            const active = isRouteActive(pathname, item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={`flex min-h-[52px] flex-col items-center justify-center gap-1 py-2 text-[11px] transition ${
                  active ? "text-ink-strong" : "text-faint hover:text-muted"
                }`}
              >
                <span
                  className={`flex h-6 w-6 items-center justify-center rounded-md ${
                    active ? "bg-elevated text-crimson" : ""
                  }`}
                >
                  <NavIcon kind={item.icon} />
                </span>
                <span className={active ? "font-medium" : ""}>{t(item.shortLabelKey)}</span>
              </Link>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
