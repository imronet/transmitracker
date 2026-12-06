# AGENTS.md - TransMiTracker Engineering Governance

This repository is governed by strict Agile and deterministic engineering rules. Every agent and contributor must follow these constraints without exception.

## 1. Architecture & Zero-Cost Budget (USD 0/month)

TransMiTracker is a personal, deterministic, self-hosted departure alert system for TransMilenio and SITP in Bogota, Colombia. It operates across 3 planes:

- **Plane 1 (`apps/web`)**: Next.js (App Router) PWA + strict TypeScript deployed on Vercel Hobby (USD 0/month).
- **Plane 2 (`packages/db` + `supabase/`)**: Supabase Postgres Free (500 MB storage cap).
  - Web uses Supavisor Transaction Pooler (`:6543`) with `prepare: false`.
  - Worker uses Supavisor Session Pooler (`:5432`).
  - Single-owner authentication with strict Row-Level Security (RLS).
- **Plane 3 (`apps/worker`)**: Lightweight Docker container (`node:22-slim`) running on Ubuntu (Pentium N3530, 8 GB RAM) for daily GTFS streaming, deterministic departure evaluation, and SQL-backed notification queuing (Telegram first, Declarative Web Push later).
- **Shared Core (`packages/core`)**: Pure deterministic domain logic with zero I/O (Colombia calendar, Osuna-Newell + RSS backward scheduling, EWMA/MAD calibrator, and Zod contracts).

## 2. Anti-Drift Rules

1. **One User Story at a Time**: Implement strictly the assigned User Story and its explicit scope. Do not implement future stories, speculative abstractions, or unrequested features.
2. **No Throwaway Scripts or Giant Fixtures**: Never leave ad-hoc research scripts, scratch files, or large sample datasets in the repository.
3. **Mandatory Delete-on-Replace**: When replacing a file, module, or approach, delete the obsolete file or code in the same change.
4. **GTFS Memory & Storage Guardrail**: Never load the full `stop_times.txt` file into memory and never upload the full GTFS dataset into Supabase Postgres. Always stream and filter only subscribed routes/stops.
5. **No GTFS-RT Before Icebox**: Do not integrate or depend on GTFS-RT feeds until `US-014` is explicitly activated from the Icebox.

## 3. QA & Verification Standards

- **Test Runner**: Use the Node.js built-in test runner (`node --test`). Do not introduce heavy testing frameworks (no Jest, Vitest, etc.).
- **Deterministic Tests**: All tests must be deterministic and offline. Never make paid or external network calls inside unit/smoke tests.
- **Pre-Commit Gate**: Always run `pnpm check` (`pnpm typecheck && pnpm test && pnpm build`) from the repository root and confirm all packages pass before committing.

## 4. Technical Hygiene

- **Zero Emojis**: Emojis are strictly prohibited in source code, comments, documentation, SQL migrations, logs, and commit messages.
- **UTF-8 Cleanliness**: All files must be valid UTF-8 with clean line endings and no binary/corrupted characters.
