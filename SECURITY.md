# Security Policy

## Supported Versions

TransMiTracker is currently in its public Alpha stage (`0.5.x-alpha`). Security fixes are applied on `main` and released on the active Alpha line:

| Version | Supported |
| --- | --- |
| `0.5.x-alpha` | Yes |
| `< 0.5.0` | No |

## Security Model Summary

TransMiTracker is designed as a single-owner, self-hosted personal transit assistant with strict least-privilege boundaries across all three planes:

1. **Zero Service-Role Key in the Web Tier (`apps/web`)**:
   - The Next.js PWA uses only `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, and the signed-in user's PKCE OAuth JWT.
   - `SUPABASE_SERVICE_ROLE_KEY` is never configured, referenced, or exposed in `apps/web` or Vercel environment variables.
2. **PostgreSQL Row-Level Security (RLS) & Least-Privilege Grants**:
   - Every user-owned table in Supabase Postgres 17 enforces RLS gated by `public.is_current_user_authorized()` and explicit `authenticated` role grants.
   - All server-side session checks use `supabase.auth.getUser()` rather than trusting unverified cookies or client sessions.
3. **Verified Telegram `chat_id` Gating (`apps/worker`)**:
   - The worker uses pull-only Telegram long polling (no public inbound webhook port required).
   - Interactive commands and calibration callbacks are only accepted from the paired `chat_id` authorized via a one-time, short-lived `/pair <CODE>` token generated inside the authenticated web dashboard.
4. **Bounded-Memory Streaming GTFS Ingestion**:
   - Official Bogota GTFS archives are streamed and filtered strictly for subscribed routes and stops, preventing unbounded memory growth and avoiding unnecessary storage of third-party datasets.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report suspected vulnerabilities privately using **GitHub Security Advisories**:

- Go to `https://github.com/imronet/transmitracker/security/advisories/new`
- Include a clear description of the issue, affected files or routes, reproduction steps, and potential impact.

You can expect an initial acknowledgment within 5 business days and coordinated disclosure once a fix is verified on `main`.
