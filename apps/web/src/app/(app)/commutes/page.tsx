import type { Metadata } from "next";
import Link from "next/link";
import { CommuteCardActions } from "@/components/commute-card-actions";
import {
  TelegramPairingPanel,
  type LinkedTelegramChannelInfo
} from "@/components/telegram-pairing-panel";
import { evaluateCommuteQuota } from "@/lib/access-portal";
import { requireAuthorizedUser } from "@/lib/auth";
import {
  DAY_OF_WEEK_SPECS,
  resolveCommuteAnchorSec,
  secondsToClock,
  TRANSIT_SYSTEM_LABELS,
  zSkewToPreset,
  type CommuteScheduleMode,
  type LegType,
  type TransitSystem
} from "@/lib/commutes";
import {
  createTranslator,
  formatActiveDaysSummaryLocalized,
  type TranslationKey
} from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";
import { formatBogotaTimestamp, formatChannelDestination } from "@/lib/status";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const metadata: Metadata = {
  title: "Commutes"
};

export const dynamic = "force-dynamic";

interface CommuteRecord {
  id: string;
  name: string;
  schedule_mode: CommuteScheduleMode;
  target_arrival_sec: number;
  target_departure_sec: number | null;
  active_days_mask: number;
  safety_margin_min: number;
  z_skew: number | string;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

interface CommuteLegRecord {
  id: string;
  commute_id: string;
  seq: number;
  leg_type: LegType;
  route_id: string | null;
  origin_stop_id: string | null;
  dest_stop_id: string | null;
  default_minutes: number | string;
}

interface TrackedRouteLookup {
  route_id: string;
  short_name: string;
  system: TransitSystem;
}

interface TrackedStopLookup {
  stop_id: string;
  code: string | null;
  name: string;
}

interface RouteLegProfileTuple {
  route_id: string;
  origin_stop_id: string;
  dest_stop_id: string;
}

interface NotificationChannelRecord {
  id: string;
  type: string;
  destination_json: unknown;
  verified: boolean;
  active: boolean;
  last_error: string | null;
  updated_at: string;
}

function formatMinutesCompact(value: number | string): string {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return "0m";
  }
  return Number.isInteger(num) ? `${num}m` : `${num.toFixed(1)}m`;
}

function profileTupleKey(routeId: string, originStopId: string, destStopId: string): string {
  return `${routeId}|${originStopId}|${destStopId}`;
}

export default async function CommutesPage() {
  const { maxCommutes } = await requireAuthorizedUser();
  const locale = await getServerLocale();
  const t = createTranslator(locale);

  const supabase = await createSupabaseServerClient();

  const [commutesRes, legsRes, channelsRes] = await Promise.all([
    supabase
      .from("commutes")
      .select(
        "id, name, schedule_mode, target_arrival_sec, target_departure_sec, active_days_mask, safety_margin_min, z_skew, enabled, created_at, updated_at"
      )
      .order("enabled", { ascending: false })
      .order("target_arrival_sec", { ascending: true })
      .order("name", { ascending: true }),
    supabase
      .from("commute_legs")
      .select(
        "id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes"
      )
      .order("commute_id", { ascending: true })
      .order("seq", { ascending: true }),
    supabase
      .from("notification_channels")
      .select("id, type, destination_json, verified, active, last_error, updated_at")
      .eq("type", "telegram")
      .eq("verified", true)
      .eq("active", true)
      .order("updated_at", { ascending: false })
      .limit(1)
  ]);

  const commutes = ((commutesRes.data ?? []) as CommuteRecord[]).sort((a, b) => {
    if (a.enabled !== b.enabled) {
      return a.enabled ? -1 : 1;
    }
    const anchorDiff = resolveCommuteAnchorSec(a) - resolveCommuteAnchorSec(b);
    if (anchorDiff !== 0) {
      return anchorDiff;
    }
    return a.name.localeCompare(b.name);
  });
  const allLegs = (legsRes.data ?? []) as CommuteLegRecord[];
  const activeChannel = ((channelsRes.data ?? []) as NotificationChannelRecord[])[0] ?? null;
  const linkedTelegram: LinkedTelegramChannelInfo | null = activeChannel
    ? (() => {
        const formatted = formatChannelDestination(
          activeChannel.type,
          activeChannel.destination_json
        );
        return {
          id: activeChannel.id,
          label: formatted.label,
          maskedTarget: formatted.maskedTarget,
          updatedAtLabel: formatBogotaTimestamp(activeChannel.updated_at),
          lastError: activeChannel.last_error
        };
      })()
    : null;
  const quota = evaluateCommuteQuota(commutes.length, maxCommutes);

  const legsByCommuteId = new Map<string, CommuteLegRecord[]>();
  const referencedRouteIds = new Set<string>();
  const referencedStopIds = new Set<string>();

  for (const leg of allLegs) {
    const list = legsByCommuteId.get(leg.commute_id) ?? [];
    list.push(leg);
    legsByCommuteId.set(leg.commute_id, list);

    if (leg.route_id) {
      referencedRouteIds.add(leg.route_id);
    }
    if (leg.origin_stop_id) {
      referencedStopIds.add(leg.origin_stop_id);
    }
    if (leg.dest_stop_id) {
      referencedStopIds.add(leg.dest_stop_id);
    }
  }

  const routeIdList = Array.from(referencedRouteIds);
  const stopIdList = Array.from(referencedStopIds);

  const [routesRes, stopsRes, profilesRes] = await Promise.all([
    routeIdList.length > 0
      ? supabase
          .from("tracked_routes")
          .select("route_id, short_name, system")
          .in("route_id", routeIdList)
      : Promise.resolve({ data: [] as TrackedRouteLookup[] }),
    stopIdList.length > 0
      ? supabase
          .from("tracked_stops")
          .select("stop_id, code, name")
          .in("stop_id", stopIdList)
      : Promise.resolve({ data: [] as TrackedStopLookup[] }),
    routeIdList.length > 0
      ? supabase
          .from("route_leg_profiles")
          .select("route_id, origin_stop_id, dest_stop_id")
          .in("route_id", routeIdList)
      : Promise.resolve({ data: [] as RouteLegProfileTuple[] })
  ]);

  const routesById = new Map(
    ((routesRes.data ?? []) as TrackedRouteLookup[]).map((r) => [r.route_id, r])
  );
  const stopsById = new Map(
    ((stopsRes.data ?? []) as TrackedStopLookup[]).map((s) => [s.stop_id, s])
  );
  const syncedProfileTuples = new Set(
    ((profilesRes.data ?? []) as RouteLegProfileTuple[]).map((p) =>
      profileTupleKey(p.route_id, p.origin_stop_id, p.dest_stop_id)
    )
  );

  const enabledCount = commutes.filter((c) => c.enabled).length;

  return (
    <div className="space-y-6">
      {/* Header Strip */}
      <div className="flex flex-col gap-3 border-b border-line pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-faint">
            {t("commutes.eyebrow")}
          </p>
          <div className="mt-1 flex flex-wrap items-baseline gap-3">
            <h1 className="text-2xl font-semibold tracking-tight text-ink-strong">
              {t("commutes.title")}
            </h1>
            <span className="font-mono text-xs tabular-nums text-muted">
              {t("commutes.countSummary", { active: enabledCount, total: commutes.length })}
            </span>
            <span
              className={`rounded-md border px-2 py-0.5 font-mono text-[11px] tabular-nums ${
                quota.reached
                  ? "border-amber-border bg-amber-bg text-amber-ink"
                  : "border-line bg-surface text-muted"
              }`}
            >
              {t("commutes.quotaSummary", { used: quota.used, max: quota.max })}
            </span>
          </div>
        </div>

        {quota.reached ? (
          <button
            type="button"
            disabled
            aria-disabled="true"
            className="inline-flex shrink-0 cursor-not-allowed items-center justify-center rounded-lg border border-line bg-subtle px-4 py-2 text-xs font-semibold text-faint opacity-80"
          >
            {t("commutes.quotaReachedButton", { used: quota.used, max: quota.max })}
          </button>
        ) : (
          <Link
            href="/commutes/new"
            className="inline-flex shrink-0 items-center justify-center rounded-lg border border-line-strong bg-cta-bg px-4 py-2 text-xs font-semibold text-cta-ink transition hover:bg-cta-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-signal"
          >
            {t("common.newCommute")}
          </Link>
        )}
      </div>

      {quota.reached ? (
        <div
          role="status"
          className="rounded-xl border border-amber-border bg-amber-bg/50 px-4 py-3 text-xs text-amber-ink"
        >
          <p className="font-semibold">
            {t("commutes.quotaReachedTitle", { used: quota.used, max: quota.max })}
          </p>
          <p className="mt-1 leading-relaxed text-ink">
            {t("commutes.quotaReachedBody")}
          </p>
        </div>
      ) : null}

      {commutes.length === 0 ? (
        <section className="rounded-xl border border-line bg-surface p-6 sm:p-8">
          <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-faint">
            {t("commutes.emptyEyebrow")}
          </p>
          <h2 className="mt-2 text-lg font-semibold tracking-tight text-ink-strong">
            {t("commutes.emptyTitle")}
          </h2>
          <p className="mt-2 max-w-xl text-sm leading-relaxed text-muted">
            {t("commutes.emptyBody")}
          </p>
          <div className="mt-5">
            <Link
              href="/commutes/new"
              className="inline-flex items-center rounded-lg border border-line-strong bg-cta-bg px-4 py-2 text-xs font-semibold text-cta-ink transition hover:bg-cta-hover"
            >
              {t("commutes.createFirst")}
            </Link>
          </div>
        </section>
      ) : (
        <div className="space-y-4">
          {commutes.map((commute) => {
            const legs = legsByCommuteId.get(commute.id) ?? [];
            const transitLegs = legs.filter((leg) => leg.leg_type === "transit");
            const allProfilesSynced =
              transitLegs.length > 0 &&
              transitLegs.every(
                (leg) =>
                  leg.route_id !== null &&
                  leg.origin_stop_id !== null &&
                  leg.dest_stop_id !== null &&
                  syncedProfileTuples.has(
                    profileTupleKey(leg.route_id, leg.origin_stop_id, leg.dest_stop_id)
                  )
              );

            const legSummaries = legs.map((leg) => {
              if (leg.leg_type === "walk") {
                return `${t("common.walk")} ${formatMinutesCompact(leg.default_minutes)}`;
              }
              if (leg.leg_type === "transfer") {
                return `${t("common.transfer")} ${formatMinutesCompact(leg.default_minutes)}`;
              }
              const route = leg.route_id ? routesById.get(leg.route_id) : undefined;
              const originStop = leg.origin_stop_id ? stopsById.get(leg.origin_stop_id) : undefined;
              const destStop = leg.dest_stop_id ? stopsById.get(leg.dest_stop_id) : undefined;
              const sysLabel = route ? TRANSIT_SYSTEM_LABELS[route.system] : t("common.transitBadge");
              const routeLabel = route?.short_name ?? leg.route_id ?? "?";
              const originLabel = originStop?.name ?? leg.origin_stop_id ?? "?";
              const destLabel = destStop?.name ?? leg.dest_stop_id ?? "?";
              return `[${sysLabel}] ${routeLabel} (${originLabel} -> ${destLabel})`;
            });

            const isForward =
              commute.schedule_mode === "forward" && commute.target_departure_sec !== null;
            const anchorSec = resolveCommuteAnchorSec(commute);
            const reliabilityPreset = zSkewToPreset(Number(commute.z_skew));
            const reliabilityLabel = t(`reliability.${reliabilityPreset}.label` as TranslationKey);
            const activeDaysSummary = formatActiveDaysSummaryLocalized(
              commute.active_days_mask,
              locale
            );

            return (
              <article
                key={commute.id}
                className="rounded-xl border border-line bg-surface p-5"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-base font-semibold tracking-tight text-ink-strong">
                        {commute.name}
                      </h2>
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[10px] tracking-wider ${
                          commute.enabled
                            ? "border-emerald-border bg-emerald-bg text-emerald-ink"
                            : "border-line-strong bg-elevated text-muted"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${
                            commute.enabled ? "bg-emerald-signal" : "bg-faint"
                          }`}
                        />
                        {commute.enabled ? t("common.enabled") : t("common.paused")}
                      </span>

                      <span
                        className={`rounded-md border px-2 py-0.5 font-mono text-[10px] tracking-wider ${
                          isForward
                            ? "border-info-border bg-info-bg text-info-ink"
                            : "border-line bg-subtle text-muted"
                        }`}
                      >
                        {isForward
                          ? t("commutes.modeForwardBadge")
                          : t("commutes.modeBackwardBadge")}
                      </span>

                      {transitLegs.length > 0 ? (
                        <span
                          className={`rounded-md border px-2 py-0.5 font-mono text-[10px] tracking-wider ${
                            allProfilesSynced
                              ? "border-emerald-border bg-emerald-bg text-emerald-ink"
                              : "border-amber-border bg-amber-bg text-amber-ink"
                          }`}
                        >
                          {allProfilesSynced
                            ? t("commutes.profilesSynced")
                            : t("commutes.pendingSync")}
                        </span>
                      ) : (
                        <span className="rounded-md border border-line bg-subtle px-2 py-0.5 font-mono text-[10px] text-faint">
                          {t("commutes.walkTransferOnly")}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-xs tabular-nums text-muted">
                      <span>
                        {isForward ? t("common.leave") : t("common.arrive")}{" "}
                        <strong className="font-semibold text-ink-strong">
                          {secondsToClock(anchorSec)}
                        </strong>{" "}
                        COT
                      </span>
                      <span>
                        {t("common.margin")} {commute.safety_margin_min}m
                      </span>
                      <span>{reliabilityLabel}</span>
                      <span className="text-faint">{activeDaysSummary}</span>
                    </div>
                  </div>

                  {/* Active Day Pills */}
                  <div
                    className="flex shrink-0 items-center gap-1"
                    aria-label={t("commutes.activeDaysAria", { days: activeDaysSummary })}
                  >
                    {DAY_OF_WEEK_SPECS.map((day) => {
                      const active = (commute.active_days_mask & day.bit) !== 0;
                      return (
                        <span
                          key={day.dayOfWeek}
                          title={t(`day.full.${day.dayOfWeek}` as TranslationKey)}
                          className={`inline-flex h-6 w-6 items-center justify-center rounded border font-mono text-[10px] ${
                            active
                              ? "border-emerald-border bg-emerald-bg font-semibold text-emerald-ink"
                              : "border-line-subtle bg-subtle text-faint"
                          }`}
                        >
                          {t(`day.letter.${day.dayOfWeek}` as TranslationKey)}
                        </span>
                      );
                    })}
                  </div>
                </div>

                {/* Ordered Leg Chain Summary */}
                <div className="mt-4 rounded-lg border border-line-subtle bg-subtle px-3.5 py-2.5">
                  <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                    {t("commutes.legChain", { count: legs.length })}
                  </p>
                  <p className="mt-1 font-mono text-xs leading-relaxed text-ink">
                    {legSummaries.length > 0 ? legSummaries.join(" -> ") : t("commutes.noLegs")}
                  </p>
                </div>

                {/* Quick Actions */}
                <div className="mt-4 border-t border-line-subtle pt-3.5">
                  <CommuteCardActions
                    commuteId={commute.id}
                    commuteName={commute.name}
                    enabled={commute.enabled}
                  />
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Self-Service Telegram Notifications Panel */}
      <TelegramPairingPanel linkedChannel={linkedTelegram} />
    </div>
  );
}
