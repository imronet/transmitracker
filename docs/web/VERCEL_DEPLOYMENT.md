# Vercel Hobby Deployment Guide (`apps/web`)

This guide covers deploying Plane 1 (`apps/web`, Next.js App Router PWA) to Vercel Hobby (USD 0/month) against your Supabase Free project (Plane 2).

## 1. Vercel Project Configuration (Monorepo)

1. Import the `TransMiTracker` Git repository into Vercel.
2. Under **Project Settings -> General -> Root Directory**, set:
   - **Root Directory**: `apps/web`
   - Enable **Include files outside the root directory in the Root Directory** so Vercel can resolve workspace packages (`@transmitracker/core`) from the monorepo root.
3. Under **Build and Development Settings**:
   - **Framework Preset**: `Next.js`
   - **Install Command**: `pnpm install --frozen-lockfile` (auto-detected from `pnpm-lock.yaml`)
   - **Build Command**: `pnpm --filter @transmitracker/core build && pnpm --filter @transmitracker/web build`
   - **Node.js Version**: `22.x`

## 2. Environment Variables (Vercel)

Add only these two public environment variables in **Project Settings -> Environment Variables** (for Production and Preview):

| Variable | Value |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | `https://<PROJECT-REF>.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Your Supabase project `anon` / publishable key |

Security rules:
- NEVER add `SUPABASE_SERVICE_ROLE_KEY`, `DATABASE_URL_SESSION`, or `TELEGRAM_BOT_TOKEN` to Vercel.
- Every server component query and server action in `apps/web` runs under the authenticated user's JWT and is strictly gated by Supabase Postgres Row-Level Security (`app_private.is_authorized_owner()`).

## 3. Supabase Auth & Redirect URLs

In the Supabase Dashboard under **Authentication -> Providers -> Google**:

1. Enable **Google** OAuth and configure your Google Cloud OAuth 2.0 Web Client ID and Secret.
2. Add your Supabase callback URL (`https://<PROJECT-REF>.supabase.co/auth/v1/callback`) to Google Cloud Console's **Authorized redirect URIs**.

In the Supabase Dashboard under **Authentication -> URL Configuration**:

1. Set **Site URL** to your production Vercel URL:
   - `https://<your-project>.vercel.app`
2. Add the following entries to **Redirect URLs**:
   - `http://localhost:3000/auth/callback`
   - `https://<your-project>.vercel.app/auth/callback`
   - Optional for preview deployments: `https://<your-project>-*.vercel.app/auth/callback`

## 4. Database Prerequisites

Ensure all SQL migrations through `supabase/migrations/0005_whoami_rpc.sql` have been applied and your Google email is registered as `active = true` in `app_private.authorized_accounts` (see `docs/database/BOOTSTRAP_SUPABASE.md`).

## 5. Installing as a Standalone PWA (iPhone / Android)

1. Open `https://<your-project>.vercel.app` in Safari (iOS) or Chrome (Android).
2. Sign in with your authorized Google account.
3. On iOS Safari, tap **Share -> Add to Home Screen** (`display: "standalone"` with `#000000` black status bar and safe-area padding).
4. Verify unauthenticated health check at `https://<your-project>.vercel.app/api/health`.
