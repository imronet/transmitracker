# Privacy Policy — TransMiTracker

**English** | [Español](PRIVACY.md)

Last updated: April 2026

TransMiTracker is an independent, deterministic, open-source civic tool (MIT License) built to help TransMilenio and SITP commuters in Bogota know **when to leave so they do not arrive late** and **when they will arrive if they leave now**.

This policy explains in plain language what data a TransMiTracker instance stores, how it is protected, and how you can revoke access or delete it at any time.

---

## 1. Core Guarantees

- **ZERO background GPS or device location tracking:** TransMiTracker never requests browser or mobile geolocation permissions, does not track your live position, and does not store GPS coordinates of your trips.
- **ZERO ads or third-party data brokering:** There are no advertisements, third-party analytics trackers, commercial profiling, or data sales.
- **Strict PostgreSQL RLS isolation:** User data is protected by Row-Level Security (RLS) policies in Supabase Postgres 17 under a single authorized owner model. The web tier never uses privileged service-role keys (`SUPABASE_SERVICE_ROLE_KEY`).

---

## 2. What Data Is Stored and Why

| Data | Purpose | Required |
| --- | --- | --- |
| **Email address & user ID (Google OAuth via Supabase Auth)** | Verify your identity and restrict access strictly to the authorized instance owner. | Yes |
| **Configured commutes, legs, target arrival times, and active days** | Compute deterministic departure windows (Backward Scheduling) and estimated arrival times (Forward ETA). | Yes |
| **Manual holiday and Ciclovia overrides** | Adjust Bogota's operating calendar when you need to override a specific date. | Optional |
| **Telegram `chat_id`** | Deliver departure alerts and respond to interactive commands (`/hoy`, `/rutas`, `/hora`, `/notif`, `/llegada`) only for the chat paired via a one-time `/pair` code. | Optional |
| **Boarding and alighting timestamps (1-tap manual check-ins)** | Calibrate your real walking and waiting times using robust statistics (EWMA/MAD). Recorded only when you explicitly tap a button in Telegram. | Optional |
| **UI preferences (`tm_locale`, `tm_theme`)** | Strictly functional cookies to remember your language (`ES`/`EN`) and theme (`Dark`/`Light`). | Functional |

---

## 3. Third-Party Infrastructure

Depending on how you deploy your self-hosted instance, TransMiTracker communicates only with the services required to operate:

- **Google OAuth:** Authentication provider for secure sign-in (PKCE flow).
- **Supabase (PostgreSQL 17 + Auth):** Storage for your commutes, calibrations, and RLS-enforced authentication.
- **Vercel:** Hosting for the Next.js PWA web interface (`apps/web`).
- **Telegram Bot API:** Alert delivery and interactive commands exclusively for the paired `chat_id`.
- **Bogota Open Data (GTFS / GTFS-RT):** Periodic download of official public transit schedules and routes. No personal data is ever sent to these public feeds.

---

## 4. Data Retention, Revocation, and Deletion

- **Retention:** Data stays in your Supabase database only for as long as you keep your instance and commutes active.
- **Revoking Google OAuth access:** You can revoke access at any time from your Google Account security settings (*Security > Third-party apps and services*).
- **Unlinking Telegram:** You can stop or remove the bot in Telegram and remove the paired channel record from your database.
- **Complete deletion:** Because TransMiTracker is self-hosted, you own your Supabase project directly. Deleting your user in Supabase Auth and its associated rows permanently removes all stored data. If you use an instance operated by someone else, contact that instance administrator to request deletion.

---

## 5. Non-Affiliation & Open Data Attribution

TransMiTracker is an independent open-source project released under the MIT License (`https://github.com/imronet/transmitracker`). **It has no affiliation, sponsorship, commercial relationship, or official endorsement from TransMilenio S.A., SITP, TuLlave, or Alcaldia Mayor de Bogota.**

Public transit routes, stops, and schedule frequencies are consumed from official Bogota open GTFS / GTFS-RT datasets.
