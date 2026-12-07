# Contributing to TransMiTracker

Thank you for your interest in contributing to TransMiTracker. This repository follows a deterministic, zero-cost-by-design engineering workflow.

## Workflow

1. Fork the repository and create a topic branch from `main` (for example, `feat/short-description` or `fix/short-description`).
2. Keep each pull request focused on a single user story or bug fix.
3. Follow the architectural boundaries in `AGENTS.md`:
   - `packages/core`: Pure deterministic domain logic with zero I/O.
   - `packages/db` and `supabase/migrations/`: Idempotent SQL migrations, RLS policies, and PGlite integration tests.
   - `apps/web`: Next.js App Router PWA using only the public Supabase anon key and user JWT (never `SUPABASE_SERVICE_ROLE_KEY`).
   - `apps/worker`: Streaming GTFS ingestion, deterministic evaluation, and Telegram bot adapter.

## Quality Gate

Before opening a pull request, run the full monorepo verification gate from the repository root:

```bash
pnpm install
pnpm check
```

`pnpm check` runs `pnpm typecheck`, `pnpm test` (using the built-in `node --test` runner across all 4 workspaces, including PGlite database tests), and `pnpm build`. All checks must pass offline with zero external network calls.

## Internationalization (ES / EN Parity)

- The web UI is Spanish-first with full English parity (`apps/web/src/lib/i18n/es.ts` and `apps/web/src/lib/i18n/en.ts`).
- Every new UI translation key must be added to both dictionaries with identical interpolation placeholders.
- Primary repository docs (`README.md`, `PRIVACY.md`) are maintained in Spanish with exact English counterparts (`README.en.md`, `PRIVACY.en.md`).

## Hygiene & Privacy Standards

- **Strict UTF-8 & Zero Emojis**: All source code, comments, SQL migrations, documentation, logs, and commit messages must be valid UTF-8 with zero emojis.
- **Zero PII or Secrets**: Never commit real personal emails, local machine filesystem paths, private IP addresses, tokens, or real personal commute habits in code, docs, or test fixtures. Use generic placeholders (`owner@example.com`, `https://your-domain.example`).
- **Delete-on-Replace**: Remove obsolete files or dead code in the same change when replacing an implementation.
