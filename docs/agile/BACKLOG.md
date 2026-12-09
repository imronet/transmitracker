# TransMiTracker Agile Backlog

## Sprint 0 - Foundation & Data Schema

- **US-001** `[Done]`: Monorepo foundation (`pnpm` workspaces, strict TypeScript base, `packages/core`, `packages/db`, `apps/web`, `apps/worker`, `supabase/migrations/.gitkeep`, `AGENTS.md`, Agile docs, `README.md`).
- **US-002** `[Done]`: Supabase Postgres schema, single-owner RLS policies, outbox queue functions, and PGlite integration tests (`supabase/migrations/`, `packages/db`).

## Sprint 1 - Pure Deterministic Core (`packages/core`)

- **US-003** `[Done]`: Colombia calendar & holiday engine (Ley Emiliani, Easter-based holidays, Law 2578 of 2026, Ciclovia window, and GTFS extended time utilities).
- **US-004** `[Done]`: Osuna-Newell + RSS backward scheduling engine (deterministic departure window calculation).
- **US-005** `[Done]`: EWMA/MAD walking & boarding time calibrator with Zod contracts.

## Sprint 2 - GTFS Streaming & Worker Engine (`apps/worker`)

- **US-006** `[Done]`: Streaming GTFS downloader and selective `stop_times.txt` filter (bounded memory, zero full-file load).
- **US-007** `[Done]`: Worker deterministic alert evaluator, channel-agnostic SKIP LOCKED outbox dispatcher, and 24/7 runtime coordinator.
- **US-008** `[Done]`: Telegram Bot adapter (pull-only long polling, secure one-time pairing, 1-tap calibration callbacks, and outbox delivery).

## Sprint 3 - Web PWA & Owner Dashboard (`apps/web`)

- **US-009** `[Done]`: Single-owner Supabase authentication, installable Next.js App Router PWA shell, system status dashboard, and Telegram pairing code generator.
- **US-010** `[Done]`: Multi-leg commute builder with normalized Bogota GTFS route and stop pattern search, atomic calibration-preserving save RPC, and least-privilege database grants.
- **US-011** `[Done]`: Today's departure plan breakdown, interactive What-If dry-run simulator, Colombia holiday & Ciclovia overrides manager, and EWMA/MAD calibration history dashboard.

## Sprint 4 - On-Demand Pipeline, Design System & UX Polish

- **US-012** `[Done]`: On-demand GTFS leg profile extraction on commute changes, shared GTFS mutex and cache permissions/CLI hardening, and What-If simulator selected date fix.
- **US-013** `[Done]`: Mythic Signal 02 visual system (TransMilenio + TuLlave), dark/light theme, and synced SemVer.
- **US-014** `[Done]`: Spanish-first i18n (ES/EN parity), 3-tier `z_skew` presets, and interactive tooltips.
- **SPIKE-001** `[Done]`: GTFS-RT (`.pb`) live feed research and peak-hour audit CLI.

## Sprint 5 - Interactive Bot Controls & Conversational UX

- **US-015** `[Done]`: Interactive Telegram bot commands (`/hoy`, `/rutas`, `/hora`, `/ayuda`), bot command menu registration (`setMyCommands`), and compact inline commute controls (pause/resume, `+/-15m` arrival nudges, plan inspection).
- **US-016** `[Done]`: Interactive `/notif` Telegram command and inline controls (`-5m`, `+5m`, `Auto`) to configure per-commute alert lead time (`alert_lead_min`) or fixed alert clock (`alert_fixed_sec`), backed by idempotent migration `0007_commute_alert_timing.sql` and safe pending outbox rescheduling.
- **BUG-002** `[Done]`: Deterministic canonical full stop-pattern selection per `(route_id, direction_id)` in streaming GTFS ingestion (`apps/worker/src/gtfs/parser.ts`), replacing first-trip selection with memory-bounded streaming evaluation ranked by maximum distinct valid stop count, trip frequency, and lexicographical `trip_id`/`shape_id` while preserving full and short-turn trip aggregation in `route_leg_profiles`.
- **US-017** `[Done]`: Pre-departure GTFS-RT (`.pb`) live monitor, memory-only filtering, bounded delay/alert ingestion in worker, compact `public.gtfsrt_leg_telemetry` table (`0008_gtfsrt_leg_telemetry.sql` with RLS + explicit `SELECT` grant), and debounced evaluator live-delay integration.
- **US-018** `[Done]`: Live GTFS-RT telemetry badges, upstream vehicle indicators, `no_vehicles` warnings, and deduplicated service alert/detour banners in the PWA Overview (`apps/web`, RLS-scoped) with 100% ES/EN i18n parity, plus concise Spanish live telemetry and detour enrichment in Telegram scheduled departure alerts and `/hoy`.

## Sprint 6 - Forward ETA Engine & Alpha Stage Formalization

- **US-019** `[Done]`: Deterministic Forward ETA engine (`computeForwardEta()`) in `@transmitracker/core`, interactive PWA arrival-time calculator with "Leave now" Bogota clock snap and non-scheduled baseline delta fix, and formal `0.5.0-alpha.1` SemVer Alpha stage declaration.
- **US-020** `[Done]`: Interactive `/llegada` (aliases `/eta`, `/arrival`) Forward ETA Telegram bot command, multi-commute inline selector (`cm:eta:<id>:now` / `<HHMM>`), quick-nudge inline controls (`+15m`, `+30m`, `Ahora`), and `setMyCommands` / `/ayuda` integration.
- **US-023** `[Done]`: Direct URL-driven Forward ETA shortcuts (`mode=forward&now=1`) from Overview and Commutes, quick simulator commute switcher preserving active direction, and unclipped desktop sidebar brand header layout.
- **US-024** `[Done]`: Installable PWA Web App Manifest (`manifest.ts`), Mythic Signal 02 app icons (`192x192`, `512x512`, `512x512` maskable, `180x180` Apple touch icon, `icon.svg`), iOS standalone metadata and safe-area polish, and public asset bypass verification.
- **US-025** `[Done]`: Bilingual Open Source documentation (`README.md` / `README.en.md`, `PRIVACY.md` / `PRIVACY.en.md`, `SECURITY.md`, `CONTRIBUTING.md`, MIT `LICENSE`), public `/privacy` web route with ES/EN i18n parity and Mythic Signal 02 theming, login/shell legal links, and anti-PII hygiene tests.

## Sprint 7 - Multi-Tenant Security & Shared GTFS Architecture

- **US-021** `[Done]`: Multi-tenant `user_id` isolation across all per-user tables (`0009_multi_tenant_rls.sql`), `public.authorized_users` directory (`owner`/`member` roles, status, `max_commutes` quota), zero-loss legacy owner backfill, per-user RLS + double-gate grants, shared global GTFS catalog and live telemetry, RLS-scoped web auth helpers (`requireAuthorizedUser`, `requireOwner`), and strict multi-user worker evaluation and Telegram `chat_id -> user_id` isolation.
- **US-022** `[Done]`: Invite-only Closed Beta access request portal (`/request-access` backed by `0010_invite_portal_and_telegram_tokens.sql`, RLS-protected `public.access_requests`, and atomic owner RPC `review_access_request`), owner-only `/admin` dashboard with user/quota management and relocated ops telemetry (all 5 worker heartbeats, GTFS snapshot, raw plans, and GTFS-RT telemetry), clean consumer Overview separation, per-user commute quota UX, and self-service 6-character Telegram linking (`public.telegram_pair_tokens` + worker `/vincular <CODE>`).
- **US-026** `[Done]`: Native departure-anchored (Forward ETA) commutes (`0011_commute_schedule_mode.sql` adding `schedule_mode` and `target_departure_sec` with constraint guards and calibration-preserving `save_commute_with_legs` RPC), segmented `Llegar a una hora` / `Salir a una hora` mode picker in Commute Builder, forward anchor badges and `Salida programada -> Llegada estimada` Overview cards with late-night cutoff warnings and 100% ES/EN i18n parity, worker `computeForwardEta()` evaluation with bounded live GTFS-RT delay adjustment and `target_departure_sec`-anchored pre-departure monitoring/alerts, and Telegram `/hoy`, `/rutas`, and `/hora` support.
- **US-027** `[Done]`: Consumer-grade Closed Beta UX polish — horizontal full-width modular `CommuteLegStrip` blocks on `/commutes` and Overview cards, refined commute action hierarchy and calm status badges, human-friendly inactive-service messaging with zero worker/ops jargon on Overview, interactive Monday-to-Sunday monthly calendar switcher (`Calendario / Lista`) on `/holidays` with Colombia holiday/Ciclovia/override indicators and 1-click date override detail panel, progressive-disclosure Calibration UX (`/calibration`) with 2-step explainer, plain-language insights, confidence bars, and collapsible EWMA/MAD statistical details, and SemVer graduation to `0.6.0-beta.1` (`BETA` stage).

## Future / Icebox (Out of Current Scope)

- **US-017** `[Icebox]`: Declarative Web Push subscription management and fallback delivery channel.
- **US-018** `[Icebox]`: Worker observability, container healthchecks, Docker Compose setup, and operational runbook.
