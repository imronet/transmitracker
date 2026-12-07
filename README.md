# TransMiTracker

**Español** | [English](README.en.md)

[![Version](https://img.shields.io/badge/version-v0.5.0--alpha.1-18181b?style=flat-square&labelColor=09090b&color=d97706)](https://github.com/imronet/transmitracker)
[![License: MIT](https://img.shields.io/badge/license-MIT-18181b?style=flat-square&labelColor=09090b&color=10b981)](LICENSE)
[![Next.js](https://img.shields.io/badge/Next.js-15-18181b?style=flat-square&labelColor=09090b&color=27272a)](apps/web)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-18181b?style=flat-square&labelColor=09090b&color=2563eb)](tsconfig.base.json)
[![Postgres 17](https://img.shields.io/badge/Postgres-17_RLS-18181b?style=flat-square&labelColor=09090b&color=336791)](supabase/migrations)
[![Docker](https://img.shields.io/badge/Docker-node%3A22--slim-18181b?style=flat-square&labelColor=09090b&color=0ea5e9)](apps/worker)

**Sabe cuándo salir para no llegar tarde; sabe a qué hora llegarás si sales ahora.**

TransMiTracker es un sistema personal, determinista y autoalojado de alertas de salida y cálculo de llegada para **TransMilenio y SITP en Bogotá, Colombia**, diseñado para operar con un presupuesto de **USD 0/mes** y sin rastreo GPS.

---

## El problema y qué resuelve

Moverse en transporte público en Bogotá implica combinar caminatas, frecuencias variables por franja horaria, días festivos y Ciclovía. Las apps tradicionales te muestran un mapa en vivo cuando ya vas tarde, o requieren rastreo GPS permanente.

TransMiTracker resuelve el problema desde la planificación determinista:

- **Planificación hacia atrás (Backward Scheduling):** Dado tu horario objetivo de llegada y tus tramos (caminata + TransMilenio/SITP), calcula la ventana exacta de salida usando el modelo de espera Osuna-Newell y combinación estadística RSS.
- **Hora estimada de llegada hacia adelante (Forward ETA):** Desde la PWA o desde Telegram, pregunta "¿a qué hora llego si salgo ahora?" con ajuste automático a la hora oficial de Bogotá (`America/Bogota`).
- **Calibración real con 1 toque (EWMA/MAD):** Al recibir tu alerta en Telegram, puedes marcar cuándo abordas y cuándo llegas con un toque. El motor ajusta tus tiempos reales de caminata y espera con estadística robusta sin usar GPS.
- **Calendario de Colombia y Ciclovía:** Calcula automáticamente festivos (Ley Emiliani, Semana Santa y Ley 2578 de 2026), horarios dominicales/festivos y ventanas de Ciclovía, con soporte para excepciones manuales.
- **Comandos interactivos en Telegram:** Consulta y controla tus trayectos directamente desde el chat con `/hoy`, `/rutas`, `/hora`, `/notif` y `/llegada`.

---

## Arquitectura (3 Planos)

```text
+-------------------------------------------------------------------+
|  PLANO 1: apps/web (Next.js 15 App Router PWA - Vercel Hobby)     |
|  - Google OAuth PKCE + anon key (sin SUPABASE_SERVICE_ROLE_KEY)   |
|  - Dashboard, Constructor de trayectos, Simulador What-If / ETA   |
|  - Ruta publica /privacy, tema Mythic Signal 02, i18n ES / EN     |
+---------------------------------+---------------------------------+
                                  | Supavisor Transaction (:6543)
                                  v
+-------------------------------------------------------------------+
|  PLANO 2: packages/db + supabase/ (Supabase Postgres 17 Free)     |
|  - Row-Level Security (RLS) de propietario unico                  |
|  - Trayectos, perfiles GTFS filtrados, calibraciones y outbox SQL |
+---------------------------------+---------------------------------+
                                  ^ Supavisor Session (:5432)
                                  |
+-------------------------------------------------------------------+
|  PLANO 3: apps/worker (Docker node:22-slim)                       |
|  - Descarga GTFS en streaming (memoria acotada, solo rutas usadas)|
|  - Evaluador determinista + cola outbox SKIP LOCKED               |
|  - Bot de Telegram (long polling, sin puertos entrantes)          |
+-------------------------------------------------------------------+
                                  |
                                  v
            packages/core (Logica pura determinista, 0 I/O)
```

| Plano | Ubicación | Tecnología y rol |
| --- | --- | --- |
| **Plano 1 (Web PWA)** | `apps/web` | Next.js 15 + TypeScript estricto en Vercel Hobby. Autenticación PKCE y acceso bajo RLS. |
| **Plano 2 (Base de datos)** | `packages/db`, `supabase/` | Supabase Postgres 17 (capa gratuita de 500 MB) con RLS, RPCs atómicas y pruebas con PGlite. |
| **Plano 3 (Worker 24/7)** | `apps/worker` | Contenedor Docker `node:22-slim` para ingesta GTFS en streaming, evaluación y bot de Telegram. |
| **Núcleo compartido** | `packages/core` | Calendario de Colombia, Backward Scheduler, Forward ETA, calibrador EWMA/MAD y contratos Zod. |

---

## Autoalojamiento rápido y desarrollo local

### Requisitos previos

- **Node.js** >= 22
- **pnpm** >= 10
- **Docker** (para ejecutar el worker en contenedor)
- Un proyecto gratuito en **Supabase** (Postgres 17 + Google OAuth habilitado) y opcionalmente un bot de **Telegram** creado con `@BotFather`.

### 1. Instalar dependencias y configurar variables de entorno

```bash
git clone https://github.com/imronet/transmitracker.git
cd transmitracker
pnpm install
cp .env.example .env
```

Revisa [`.env.example`](.env.example) y completa tus credenciales (usa valores propios; nunca subas `.env` al repositorio):

- `DATABASE_URL_TRANSACTION` (puerto `:6543` para web) y `DATABASE_URL_SESSION` (puerto `:5432` para worker).
- `NEXT_PUBLIC_SUPABASE_URL` y `NEXT_PUBLIC_SUPABASE_ANON_KEY` (clave pública; **nunca** configures `SUPABASE_SERVICE_ROLE_KEY` en `apps/web` ni en Vercel).
- `TELEGRAM_BOT_TOKEN` (opcional; si se omite, el worker usa un adaptador de registro en consola).
- `GTFS_FEED_URL` y `GTFS_DATA_DIR`.

### 2. Aplicar migraciones de Supabase en orden

Ejecuta las migraciones SQL de `supabase/migrations/` en estricto orden secuencial:

1. `0001_initial_schema.sql`
2. `0002_rls_and_outbox_functions.sql`
3. `0003_route_patterns.sql`
4. `0004_trip_checkins.sql`
5. `0005_whoami_rpc.sql`
6. `0006_commute_builder_and_grants.sql`
7. `0007_commute_alert_timing.sql`

Consulta la guía detallada en [`docs/database/BOOTSTRAP_SUPABASE.md`](docs/database/BOOTSTRAP_SUPABASE.md) y el despliegue web en [`docs/web/VERCEL_DEPLOYMENT.md`](docs/web/VERCEL_DEPLOYMENT.md).

### 3. Verificar todo el monorepo (sin red)

```bash
pnpm check
```

Este comando ejecuta `typecheck`, las pruebas deterministas con `node --test` (incluyendo PGlite) en los 4 paquetes y el `build` completo de producción.

### 4. Ejecutar el worker con Docker

```bash
docker build -f apps/worker/Dockerfile -t transmitracker-worker .
docker run --rm --env-file .env transmitracker-worker
```

---

## Privacidad, seguridad y no afiliación

- **Política de Privacidad:** [`PRIVACY.md`](PRIVACY.md) (Español) / [`PRIVACY.en.md`](PRIVACY.en.md) (English) — también disponible en la ruta pública `/privacy` de la aplicación web.
- **Seguridad:** [`SECURITY.md`](SECURITY.md)
- **Cómo contribuir:** [`CONTRIBUTING.md`](CONTRIBUTING.md)
- **Licencia:** [`LICENSE`](LICENSE) (MIT)

### Aviso de no afiliación y datos abiertos

TransMiTracker es una herramienta cívica independiente de código abierto. **No tiene afiliación, patrocinio ni respaldo oficial de TransMilenio S.A., SITP, TuLlave ni de la Alcaldía Mayor de Bogotá.** Los horarios y rutas públicas se consumen a partir de los conjuntos de datos abiertos oficiales GTFS / GTFS-RT de Bogotá.
