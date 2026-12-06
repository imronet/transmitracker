# TransMiTracker

Personal, deterministic, self-hosted departure alert system for TransMilenio and SITP in Bogota, Colombia, designed to run at USD 0/month.

## 3-Plane Architecture

- **Plane 1 (`apps/web`)**: Next.js (App Router) PWA + strict TypeScript deployed on Vercel Hobby.
- **Plane 2 (`packages/db`, `supabase/`)**: Supabase Postgres Free (500 MB max) with Supavisor Transaction (`:6543`, `prepare: false`) for web, Session (`:5432`) for worker, and single-owner RLS.
- **Plane 3 (`apps/worker`)**: Lightweight `node:22-slim` Docker worker on Ubuntu for daily GTFS streaming, deterministic evaluation, and SQL-queued notifications (Telegram first, Web Push later).
- **Shared Core (`packages/core`)**: Pure deterministic logic without I/O (Colombia calendar, Osuna-Newell + RSS backward scheduling, EWMA/MAD calibrator, and Zod schemas).

## Prerequisites

- Node.js >= 22
- pnpm >= 10
- Docker (for `apps/worker` container builds)

## Basic Commands

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm check
```
