# TransMiTracker

[Español](README.md) | **English**

[![Version](https://img.shields.io/badge/version-v0.5.0--alpha.1-18181b?style=flat-square&labelColor=09090b&color=d97706)](https://github.com/imronet/transmitracker)
[![License: MIT](https://img.shields.io/badge/license-MIT-18181b?style=flat-square&labelColor=09090b&color=10b981)](LICENSE)
[![Next.js](https://img.shields.io/badge/Next.js-15-18181b?style=flat-square&labelColor=09090b&color=27272a)](apps/web)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-18181b?style=flat-square&labelColor=09090b&color=2563eb)](tsconfig.base.json)
[![Postgres 17](https://img.shields.io/badge/Postgres-17_RLS-18181b?style=flat-square&labelColor=09090b&color=336791)](supabase/migrations)
[![Docker](https://img.shields.io/badge/Docker-node%3A22--slim-18181b?style=flat-square&labelColor=09090b&color=0ea5e9)](apps/worker)

**Know when to leave so you do not arrive late; know when you will arrive if you leave now.**

TransMiTracker is a personal, deterministic, self-hosted departure alert and arrival estimator for **TransMilenio and SITP in Bogota, Colombia**, engineered to run at **USD 0/month** with zero background GPS tracking.

---

## The Problem & What It Solves

Commuting across Bogota means combining walking legs, shifting bus headways, Colombian public holidays, and Sunday Ciclovia closures. Conventional transit apps show a live map once you are already running late, or rely on continuous background GPS tracking.

TransMiTracker approaches the commute deterministically:

- **Backward Departure Planning:** Given your target arrival time and multi-leg route (walk + TransMilenio/SITP), it computes your exact departure window using Osuna-Newell waiting time estimation and RSS variance combination.
- **Forward ETA ("Leave Now"):** From the PWA or Telegram, check your expected arrival time if you walk out the door right now, snapped to Bogota local time (`America/Bogota`).
- **Real Travel-Time Calibration (EWMA/MAD):** When a Telegram alert arrives, record boarding and arrival with 1-tap buttons. The calibrator adapts your real walking and waiting times using robust statistics without GPS.
- **Colombian Holiday & Ciclovia Engine:** Automatically computes Colombian holidays (Ley Emiliani, Easter-based dates, and Law 2578 of 2026), Sunday/holiday schedules, and Ciclovia windows, with manual date overrides.
- **Interactive Telegram Commands:** Inspect and adjust your commutes directly from chat using `/hoy`, `/rutas`, `/hora`, `/notif`, and `/llegada`.

---

## Architecture (3 Planes)

```text
+-------------------------------------------------------------------+
|  PLANE 1: apps/web (Next.js 15 App Router PWA - Vercel Hobby)     |
|  - Google OAuth PKCE + anon key (zero SUPABASE_SERVICE_ROLE_KEY)  |
|  - Dashboard, Commute Builder, What-If & Forward ETA Simulator    |
|  - Public /privacy page, Mythic Signal 02 theme, ES / EN i18n     |
+---------------------------------+---------------------------------+
                                  | Supavisor Transaction (:6543)
                                  v
+-------------------------------------------------------------------+
|  PLANE 2: packages/db + supabase/ (Supabase Postgres 17 Free)     |
|  - Single-owner Row-Level Security (RLS)                          |
|  - Commutes, filtered GTFS profiles, calibrations, SQL outbox     |
+---------------------------------+---------------------------------+
                                  ^ Supavisor Session (:5432)
                                  |
+-------------------------------------------------------------------+
|  PLANE 3: apps/worker (Docker node:22-slim)                       |
|  - Streaming GTFS sync (bounded memory, subscribed routes only)   |
|  - Deterministic evaluator + SKIP LOCKED outbox dispatcher        |
|  - Telegram Bot adapter (pull-only long polling, no open ports)   |
+-------------------------------------------------------------------+
                                  |
                                  v
               packages/core (Pure deterministic logic, 0 I/O)
```

| Plane | Location | Stack & Role |
| --- | --- | --- |
| **Plane 1 (Web PWA)** | `apps/web` | Next.js 15 + strict TypeScript on Vercel Hobby. PKCE auth and RLS-scoped queries. |
| **Plane 2 (Database)** | `packages/db`, `supabase/` | Supabase Postgres 17 (500 MB free tier) with RLS, atomic RPCs, and PGlite integration tests. |
| **Plane 3 (24/7 Worker)** | `apps/worker` | Lightweight `node:22-slim` Docker container for streaming GTFS sync, evaluation, and Telegram bot. |
| **Shared Core** | `packages/core` | Colombia calendar, Backward Scheduler, Forward ETA, EWMA/MAD calibrator, and Zod schemas. |

---

## Quick Self-Hosting & Local Development

### Prerequisites

- **Node.js** >= 22
- **pnpm** >= 10
- **Docker** (for running the containerized worker)
- A free **Supabase** project (Postgres 17 + Google OAuth enabled) and optionally a **Telegram** bot token from `@BotFather`.

### 1. Install Dependencies & Configure Environment

```bash
git clone https://github.com/imronet/transmitracker.git
cd transmitracker
pnpm install
cp .env.example .env
```

Review [`.env.example`](.env.example) and populate your values (never commit `.env`):

- `DATABASE_URL_TRANSACTION` (port `:6543` for web) and `DATABASE_URL_SESSION` (port `:5432` for worker).
- `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` (public key only; **never** set `SUPABASE_SERVICE_ROLE_KEY` in `apps/web` or Vercel).
- `TELEGRAM_BOT_TOKEN` (optional; when omitted, the worker falls back to console logging).
- `GTFS_FEED_URL` and `GTFS_DATA_DIR`.

### 2. Apply Supabase Migrations in Order

Run the SQL migrations in `supabase/migrations/` in strict sequential order:

1. `0001_initial_schema.sql`
2. `0002_rls_and_outbox_functions.sql`
3. `0003_route_patterns.sql`
4. `0004_trip_checkins.sql`
5. `0005_whoami_rpc.sql`
6. `0006_commute_builder_and_grants.sql`
7. `0007_commute_alert_timing.sql`

See [`docs/database/BOOTSTRAP_SUPABASE.md`](docs/database/BOOTSTRAP_SUPABASE.md) for database setup and [`docs/web/VERCEL_DEPLOYMENT.md`](docs/web/VERCEL_DEPLOYMENT.md) for Vercel deployment.

### 3. Verify the Full Monorepo (Offline)

```bash
pnpm check
```

This runs `typecheck`, deterministic `node --test` suites (including PGlite) across all 4 workspaces, and the full production `build`.

### 4. Start the Docker Worker

```bash
docker build -f apps/worker/Dockerfile -t transmitracker-worker .
docker run --rm --env-file .env transmitracker-worker
```

---

## Privacy, Security & Non-Affiliation

- **Privacy Policy:** [`PRIVACY.en.md`](PRIVACY.en.md) (English) / [`PRIVACY.md`](PRIVACY.md) (Spanish) — also served publicly at `/privacy` in the web app.
- **Security Policy:** [`SECURITY.md`](SECURITY.md)
- **Contributing Guide:** [`CONTRIBUTING.md`](CONTRIBUTING.md)
- **License:** [`LICENSE`](LICENSE) (MIT)

### Non-Affiliation & Open Data Attribution

TransMiTracker is an independent open-source civic tool. **It has no affiliation, sponsorship, or official endorsement from TransMilenio S.A., SITP, TuLlave, or Alcaldia Mayor de Bogota.** Public transit schedules and routes are consumed from official Bogota open GTFS / GTFS-RT datasets.
