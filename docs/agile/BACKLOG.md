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

## Sprint 4 - Hardening & Secondary Delivery

- **US-012** `[Todo]`: Declarative Web Push subscription management and fallback delivery channel.
- **US-013** `[Todo]`: Worker observability, container healthchecks, Docker Compose setup, and operational runbook.

## Icebox (Out of Current Scope)

- **US-014** `[Icebox]`: GTFS-RT real-time vehicle position/trip update integration (deferred until deterministic static pipeline is validated).
