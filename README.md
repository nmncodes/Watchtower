# Watchtower

**Uptime monitoring that tells you what broke, not just that something did.** Watchtower checks your sites from five continents, works out the root cause of an outage from the evidence, and lets you replay it minute by minute.

**[Replay an outage at /demo](https://watchtower.codes/demo)** (no account needed). It runs the real engine on a simulated ticket shop.

Built with **Next.js 16**, **Prisma**, **Neon PostgreSQL**, and **shadcn/ui**.

---

## Table of Contents

- [What makes it different](#what-makes-it-different)
- [Features](#features)
- [Tech Stack](#tech-stack)
- [Architecture](#architecture)
- [Getting Started](#getting-started)
  - [Prerequisites](#prerequisites)
  - [Installation](#installation)
  - [Environment Variables](#environment-variables)
  - [Database Setup](#database-setup)
  - [Running Locally](#running-locally)
- [Project Structure](#project-structure)
- [Database Schema](#database-schema)
- [API Reference](#api-reference)
  - [Authentication](#authentication-api)
  - [Monitors](#monitors-api)
  - [Incidents](#incidents-api)
  - [Status Pages](#status-pages-api)
  - [Notification Channels](#notification-channels-api)
  - [Cron](#cron-api)
- [Monitoring Engine](#monitoring-engine)
- [Notifications](#notifications)
- [Public Status Pages](#public-status-pages)
- [Dashboard](#dashboard)
- [Deployment](#deployment)
  - [Vercel](#deploy-to-vercel)
  - [Cron Configuration](#cron-configuration)
- [Contributing](#contributing)
- [License](#license)

---

## What makes it different

**One alert, with the cause.** When a database takes two services down, you get one message: the database is down, here is the evidence, here is what it took with it. The other two stay quiet.

**A War Room you can rewind.** Every service on one timeline, one line per region. Drag back through an outage and the whole screen, including the diagnosis, shows what was known at that moment.

**It keeps working when things break.** Three checkers were killed with `SIGKILL` 61 times in a minute while sites went up and down and the webhook failed one time in five. All 29 outages and recoveries were announced, none twice (`pnpm chaos`). Finding what is due takes about 5 ms with 1,000 monitors or 100,000 (`pnpm loadtest`).

**Exact numbers on a small database.** Each check folds into a mergeable latency sketch, and status is stored as a timeline. Replaying 30 days of one monitor with one 100-minute outage (`pnpm bench`):

| | Rows kept | Uptime shown | p95 shown |
|---|---|---|---|
| Write every check | 17,286 | 99.75% | 559 ms |
| Write only on change (Watchtower v1) | 54 | **22.2%** | not available |
| Rollups and timeline (v2) | 1,228 | 99.75% | 561 ms |

**Diagnosis you can check.** On 800 random simulated faults with noisy probes, the engine named the injected cause 96% of the time, and services dragged down by a dependency blamed the right one 99% of the time. These are simulated faults, not production incidents. Every answer lists the evidence for and against it.

How it all works: [docs/ENGINE.md](docs/ENGINE.md).

---

## Features

- **HTTP Monitoring** — Ping any URL at configurable intervals (10s–3600s). Detects UP, DOWN, and DEGRADED states based on HTTP status codes and response times.
- **Cron job monitoring** — Your job calls a URL when it finishes. If it goes quiet, fails or starts taking longer than usual, you hear about it.
- **Deploy tracking** — One `curl` in CI. If a service breaks soon after, the alert names the version and the one to go back to.
- **Content checks** — Catch pages that answer 200 but show the wrong thing.
- **Certificate warnings** — 14, 7, 3 and 1 days before expiry.
- **War Room** — Fleet-wide timeline with playback, incident replay and point-in-time diagnosis.
- **Root-cause diagnosis** — Ranks 12 kinds of cause (dependency, DNS, TLS, overload, bad deploy, one region, and more) with the evidence behind each.
- **Error budgets** — Availability targets per monitor, with multi-window burn-rate alerts. Latency targets catch sites that are up but too slow.
- **Postmortem drafts** — Impact, timeline and probable cause as Markdown, written from recorded data.
- **Response Time Charts** — Median and 95th percentile over 24h / 7d / 30d / 90d.
- **Uptime Percentage** — Measured in time, not rows. Periods with no checks count as unknown, never as uptime.
- **Sparklines** — Inline mini-charts on the monitors list and dashboard overview for at-a-glance trends.
- **Uptime Bar** — Visual slot-based uptime history bar on each monitor detail page (similar to UptimeRobot/GitHub style).
- **Performance Stats** — Median, p95 and p99 per monitor, response time per region, and time spent in DNS, TCP, TLS and the server.
- **Automatic Incident Management** — Incidents are auto-created when a monitor goes DOWN and auto-resolved when it recovers. Timeline entries are added for every status change.
- **Manual Incidents** — Create and manage incidents manually with status progression: Investigating → Identified → Monitoring → Resolved.
- **Notifications** — Email, Slack, Discord and webhooks, with the likely cause and affected services. Each channel retries on its own, and Settings shows what was delivered. Per-user notification channels with enable/disable toggle.
- **Public Status Pages** — Create branded, publicly accessible status pages with a custom slug. Shows real-time service status and recent incidents. No authentication required for viewers.
- **Authentication** — Credentials + Google OAuth via NextAuth.js v5 with JWT sessions. Registration with bcrypt password hashing. Dashboard routes are protected via middleware.
- **Dark Mode** — Full light/dark theme support via `next-themes`.
- **Cron Endpoint** — `/api/cron` checks all due monitors. Can be triggered by Vercel Cron, GitHub Actions, or any external scheduler. Protected by a shared secret.
- **Multi-Region Support** — Configurable region labels per monitor (us-east-1, us-west-2, eu-west-1, ap-south-1).

---

## Tech Stack

| Layer | Technology |
|---|---|
| **Framework** | [Next.js 16](https://nextjs.org/) (App Router, React 19) |
| **Database** | [Neon PostgreSQL](https://neon.tech/) (serverless) |
| **ORM** | [Prisma 7](https://www.prisma.io/) with `@prisma/adapter-neon` |
| **Auth** | [NextAuth.js v5](https://authjs.dev/) (Credentials provider, JWT) |
| **UI Components** | [shadcn/ui](https://ui.shadcn.com/) + [Radix UI](https://www.radix-ui.com/) |
| **Charts** | [Recharts 2](https://recharts.org/) |
| **Styling** | [Tailwind CSS 4](https://tailwindcss.com/) |
| **Validation** | [Zod](https://zod.dev/) |
| **Forms** | [React Hook Form](https://react-hook-form.com/) |
| **Icons** | [Lucide React](https://lucide.dev/) |
| **Email** | [Nodemailer](https://nodemailer.com/) |
| **Notifications** | Toast via [Sonner](https://sonner.emilkowal.dev/) |
| **Analytics** | [Vercel Analytics](https://vercel.com/analytics) |
| **Language** | TypeScript 5.7 |
| **Package Manager** | pnpm |

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                        Next.js App Router                        │
├─────────────┬─────────────┬──────────────┬──────────────────────┤
│  Landing    │  Auth Pages │  Dashboard   │  Public Status Page  │
│  (/)        │  (/auth/*)  │  (/dashboard)│  (/status/[slug])    │
├─────────────┴─────────────┴──────────────┴──────────────────────┤
│                         API Routes                               │
│  /api/auth/*  /api/monitors/*  /api/incidents/*  /api/cron      │
│  /api/status-pages/*  /api/notification-channels/*               │
├──────────────────────────────────────────────────────────────────┤
│                     Business Logic                               │
│  lib/monitor-checker.ts  lib/notifications.ts  lib/session.ts   │
├──────────────────────────────────────────────────────────────────┤
│  Prisma ORM  ─→  Neon PostgreSQL (serverless, @prisma/adapter-neon) │
└──────────────────────────────────────────────────────────────────┘
         ↑
   Vercel Cron / External Scheduler
   hits GET /api/cron?secret=<CRON_SECRET>
```

When `DEMO_DAILY_CLEANUP_ENABLED=true`, the cron route also clears demo user data once per day during the configured UTC hour (`DEMO_CLEANUP_HOUR_UTC`, first 5 minutes window).

**Data Flow:**

```
Cron / "Check now" / queue
  → probe from 5 regions → quorum verdict
  → ingest, in one transaction:  fold into bucket · advance timeline · open or resolve incident
  → settle, after the whole batch:  diagnose → suppress if a dependency is to blame → notify
```

---

## Getting Started

### Prerequisites

- **Node.js** 18+ (Node 20+ recommended)
- **pnpm** (`npm install -g pnpm`)
- **PostgreSQL** database (recommended: [Neon](https://neon.tech/) free tier)
- **SMTP credentials** for email notifications (optional — Gmail, Resend, etc.)

### Installation

```bash
git clone https://github.com/your-username/watchtower.git
cd watchtower
pnpm install
```

### Environment Variables

Create a `.env` file in the project root:

```env
# ── Database ────────────────────────────────────────────────
DATABASE_URL="postgresql://user:password@host/database?sslmode=require"

# ── Cron Secret ─────────────────────────────────────────────
# Protects the /api/cron endpoint. Set to any secure random string.
CRON_SECRET="your-random-secret"

# ── NextAuth ────────────────────────────────────────────────
AUTH_SECRET="generate-with-openssl-rand-base64-32"
AUTH_URL="http://localhost:3000"

# ── Demo Access ──────────────────────────────────────────────
# Signed cookie secret for /demo sessions
DEMO_ACCESS_SECRET="generate-with-openssl-rand-base64-32"
# Optional custom demo user identity
DEMO_USER_ID="watchtower_demo_user"
DEMO_USER_EMAIL="demo@watchtower.local"
# Daily demo workspace reset controls (UTC)
DEMO_DAILY_CLEANUP_ENABLED="true"
DEMO_CLEANUP_HOUR_UTC="3"
DEMO_MONITOR_TTL_MINUTES="15"

# ── Google OAuth (optional, required for "Continue with Google") ──
GOOGLE_CLIENT_ID="your-google-oauth-client-id"
GOOGLE_CLIENT_SECRET="your-google-oauth-client-secret"

# ── SMTP (for email notifications) ─────────────────────────
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-email@gmail.com
SMTP_PASS=your-app-password
SMTP_FROM=your-email@gmail.com

# ── Distributed Probes (optional, for global quorum checks) ─
MONITOR_DISTRIBUTED_REGIONS="us-east-1,us-west-2,eu-west-1,ap-south-1,ap-southeast-1"
MONITOR_REGION_PROBE_AUTH_TOKEN="same-secret-as-worker-PROBE_AUTH_TOKEN"
# Optional per-region overrides (takes precedence over MONITOR_REGION_PROBE_AUTH_TOKEN)
MONITOR_REGION_PROBE_AUTH_TOKENS='{"us-east-1":"token-a","us-west-2":"token-b","eu-west-1":"token-c","ap-south-1":"token-d","ap-southeast-1":"token-e"}'
MONITOR_REGION_PROBE_ENDPOINTS='{"us-east-1":"https://watchtower-probe-use1.<your-subdomain>.workers.dev/probe","us-west-2":"https://watchtower-probe-usw2.<your-subdomain>.workers.dev/probe","eu-west-1":"https://watchtower-probe-euw1.<your-subdomain>.workers.dev/probe","ap-south-1":"https://watchtower-probe-aps1.<your-subdomain>.workers.dev/probe","ap-southeast-1":"https://watchtower-probe-apse1.<your-subdomain>.workers.dev/probe"}'
```

Probe classification note: WAF challenge-style 403 responses (for example Cloudflare bot checks) are treated as UP, while other 4xx responses remain DEGRADED.

> **Tip:** Generate `AUTH_SECRET` with `openssl rand -base64 32`.

Google Cloud Console setup (for local development):

1. Create an OAuth 2.0 Web application credential.
2. Add `http://localhost:3000` to **Authorized JavaScript origins**.
3. Add `http://localhost:3000/api/auth/callback/google` to **Authorized redirect URIs**.

### Database Setup

```bash
# Generate the Prisma client
pnpm prisma generate

# Push schema to database (or run migrations)
pnpm prisma db push

# (Alternative) Run migrations
pnpm prisma migrate deploy
```

Any Postgres works: Neon URLs use the serverless driver, everything else uses `pg`. For a local database full of realistic history:

```bash
docker run -d -p 5432:5432 -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=watchtower postgres:16
export DATABASE_URL=postgresql://postgres@localhost:5432/watchtower
pnpm prisma migrate deploy && pnpm seed:demo
```

**Upgrading from v1:** run the migration, then `pnpm backfill` to preview and `pnpm backfill --write` to rebuild past uptime from your existing check rows.

### Running Locally

```bash
pnpm dev
```

Open [http://localhost:3000](http://localhost:3000). Register a new account to get started.

---

## Project Structure

```
watchtower/
├── app/
│   ├── page.tsx                    # Landing page
│   ├── layout.tsx                  # Root layout (providers, fonts, analytics)
│   ├── globals.css                 # Global styles
│   ├── api/
│   │   ├── auth/
│   │   │   ├── [...nextauth]/      # NextAuth route handler
│   │   │   └── register/route.ts   # POST /api/auth/register
│   │   ├── cron/route.ts           # GET /api/cron — monitor checker
│   │   ├── monitors/
│   │   │   ├── route.ts            # GET/POST /api/monitors
│   │   │   └── [id]/
│   │   │       ├── route.ts        # GET/PATCH/DELETE /api/monitors/:id
│   │   │       └── check/route.ts  # POST /api/monitors/:id/check
│   │   ├── incidents/
│   │   │   ├── route.ts            # GET/POST /api/incidents
│   │   │   └── [id]/route.ts       # GET/PATCH/DELETE /api/incidents/:id
│   │   ├── status-pages/
│   │   │   ├── route.ts            # GET/POST /api/status-pages
│   │   │   ├── [id]/route.ts       # GET/PATCH/DELETE /api/status-pages/:id
│   │   │   └── public/[slug]/route.ts  # GET public status page data
│   │   └── notification-channels/
│   │       ├── route.ts            # GET/POST /api/notification-channels
│   │       └── [id]/route.ts       # PATCH/DELETE /api/notification-channels/:id
│   ├── auth/
│   │   ├── login/page.tsx          # Login page
│   │   └── register/page.tsx       # Registration page
│   ├── dashboard/
│   │   ├── layout.tsx              # Dashboard layout (sidebar, navbar)
│   │   ├── page.tsx                # Dashboard overview
│   │   ├── monitors/
│   │   │   ├── page.tsx            # Monitors list with sparklines
│   │   │   └── [id]/page.tsx       # Monitor detail with charts
│   │   ├── incidents/page.tsx      # Incident management
│   │   └── settings/page.tsx       # Settings (profile, status pages, channels)
│   └── status/
│       └── [slug]/page.tsx         # Public status page viewer
├── components/
│   ├── auth-provider.tsx           # NextAuth SessionProvider
│   ├── theme-provider.tsx          # next-themes ThemeProvider
│   ├── create-monitor-dialog.tsx   # Monitor creation dialog
│   ├── edit-monitor-dialog.tsx     # Monitor edit dialog
│   ├── create-incident-dialog.tsx  # Manual incident creation
│   ├── delete-confirm-dialog.tsx   # Generic delete confirmation
│   ├── status-page-dialog.tsx      # Status page CRUD dialog
│   ├── notification-channel-dialog.tsx  # Notification channel CRUD
│   └── ui/                         # shadcn/ui components (50+)
├── lib/
│   ├── auth.ts                     # NextAuth configuration
│   ├── auth.config.ts              # Auth config (callbacks, pages)
│   ├── prisma.ts                   # Prisma client (Neon adapter)
│   ├── session.ts                  # getCurrentUserId() helper
│   ├── monitor-checker.ts          # Ping engine + incident logic
│   ├── notifications.ts            # Email & webhook dispatcher
│   ├── validations.ts              # Zod schemas for all entities
│   ├── utils.ts                    # cn() Tailwind utility
│   └── generated/prisma/           # Generated Prisma client
├── prisma/
│   ├── schema.prisma               # Database schema
│   └── migrations/                 # Migration files
├── middleware.ts                    # Auth middleware (protects /dashboard/*)
├── prisma.config.ts                # Prisma config with dotenv
├── next.config.mjs                 # Next.js configuration
├── components.json                 # shadcn/ui configuration
├── package.json
├── tsconfig.json
└── pnpm-lock.yaml
```

---

## Database Schema

### Models

| Model | Description |
|---|---|
| **User** | Authenticated users with email/password. Roles: `ADMIN`, `USER`. |
| **Account** / **Session** | NextAuth adapter tables for OAuth and sessions. |
| **Monitor** | A URL to monitor. Has interval, region, status (`UP`, `DOWN`, `DEGRADED`, `PAUSED`). |
| **Check** | Individual ping result: status, response time (ms), HTTP code. Indexed by `[monitorId, createdAt]`. |
| **TelemetryBucket** | Latency sketch and counters per region for one slice of time. 15 min, folded into 1 h after 7 days and 1 day after 35. |
| **StatusInterval** | One row per status change. Uptime is measured from these. |
| **BurnAlert** | Raised while an error budget is being spent too fast. |
| **Delivery** | Outbox: one row per alert per channel, retried until delivered. |
| **Deploy** / **ApiKey** | Releases reported from CI, and the hashed keys that report them. |
| **RateLimit** / **SystemState** | Shared by every server process. |
| **Incident** | Service outage record. Statuses: `INVESTIGATING` → `IDENTIFIED` → `MONITORING` → `RESOLVED`. |
| **IncidentUpdate** | Timeline entries for incidents (status changes with messages). |
| **StatusPage** | Public status page with custom slug, title, description, and selected monitors. |
| **NotificationChannel** | Email or Webhook notification destination. Per-user with enable/disable. |

### Entity Relationships

```
User ─┬─→ Monitor ─┬─→ Check
      │            └─→ Incident ─→ IncidentUpdate
      ├─→ StatusPage
      └─→ NotificationChannel
```

---

## API Reference

All API routes return JSON. Protected routes require an authenticated session (JWT cookie).

### Authentication API

| Method | Endpoint | Description | Auth |
|---|---|---|---|
| POST | `/api/auth/register` | Create account (name, email, password) | No |
| POST | `/api/auth/[...nextauth]` | NextAuth sign-in/sign-out handlers | No |

### Monitors API

| Method | Endpoint | Description | Auth |
|---|---|---|---|
| GET | `/api/monitors` | List all monitors (includes last 30 checks) | Yes |
| POST | `/api/monitors` | Create a new monitor | Yes |
| GET | `/api/monitors/:id?range=24h\|7d\|30d` | Get monitor with checks and incidents | Yes |
| PATCH | `/api/monitors/:id` | Update monitor (name, url, interval, region, status) | Yes |
| DELETE | `/api/monitors/:id` | Delete monitor (cascading) | Yes |
| POST | `/api/monitors/:id/check` | Trigger an immediate check | Yes |
| GET | `/api/monitors/:id/telemetry?range=24h\|7d\|30d\|90d` | Uptime, percentiles, regions, budget, diagnosis | Yes |
| GET | `/api/fleet?range=24h\|3d\|7d` | Everything the War Room draws. Add `&since=<ms>` for a small top-up | Yes |

### Incidents API

| Method | Endpoint | Description | Auth |
|---|---|---|---|
| GET | `/api/incidents` | List all incidents for user's monitors | Yes |
| POST | `/api/incidents` | Create a manual incident | Yes |
| GET | `/api/incidents/:id` | Get incident with timeline | Yes |
| PATCH | `/api/incidents/:id` | Update status/summary/resolvedAt | Yes |
| DELETE | `/api/incidents/:id` | Delete incident | Yes |
| GET | `/api/incidents/:id/postmortem` | Postmortem draft as Markdown | Yes |

### Status Pages API

| Method | Endpoint | Description | Auth |
|---|---|---|---|
| GET | `/api/status-pages` | List user's status pages | Yes |
| POST | `/api/status-pages` | Create status page (unique slug) | Yes |
| GET | `/api/status-pages/:id` | Get status page by ID | Yes |
| PATCH | `/api/status-pages/:id` | Update status page | Yes |
| DELETE | `/api/status-pages/:id` | Delete status page | Yes |
| GET | `/api/status-pages/public/:slug` | **Public** — get status page data | No |

### Notification Channels API

| Method | Endpoint | Description | Auth |
|---|---|---|---|
| GET | `/api/notification-channels` | List user's notification channels | Yes |
| POST | `/api/notification-channels` | Create channel (EMAIL or WEBHOOK) | Yes |
| PATCH | `/api/notification-channels/:id` | Update channel | Yes |
| DELETE | `/api/notification-channels/:id` | Delete channel | Yes |

### Jobs and deploys

| Method | Endpoint | Description | Auth |
|---|---|---|---|
| GET, POST | `/api/ping/:token` | A job finished. `?s=start` begins timing, `?s=fail` or `?code=1` reports failure | Token in URL |
| POST | `/api/deploys` | `{ "monitor": "Orders API", "version": "v2.14.0" }` | `Bearer` API key |
| GET | `/api/health` | Is the process up? | No |
| GET | `/api/health?deep=1` | Are checks and alerts moving? 503 if not | No |

### Cron API

| Method | Endpoint | Description | Auth |
|---|---|---|---|
| GET | `/api/cron?secret=<CRON_SECRET>` | Check all due monitors | Secret |

Works through everything that is due, for up to `CRON_TIME_BUDGET_MS` (25 s by default). Calls can overlap: each monitor is claimed by exactly one of them. If the reply says `"more": true`, one caller cannot keep up, so add a second cron job with the same URL.

```json
{ "mode": "sync", "checked": 42, "down": 1, "failed": 0, "more": false, "delivered": 1 }
```

---

## Monitoring Engine

| File | Job |
|---|---|
| `lib/monitor-checker.ts` | Probes a URL from every region and takes the quorum verdict |
| `lib/ingest.ts` | Turns a result into stored state, in one transaction |
| `lib/incidents.ts` | Diagnoses new incidents, decides who hears about them, evaluates budgets |
| `lib/schedule.ts` | Claims due monitors, safely, from any number of processes |
| `lib/globalping.ts` | Tracks probe credits, and backs off when the network is down |
| `lib/deliveries.ts` | The alert outbox: queue, send, retry |
| `lib/heartbeat.ts` | Cron jobs that report in |
| `lib/telemetry.ts` | Loads history for the engine and compacts old buckets |
| `lib/engine/` | The maths. Pure functions with no database, network or clock, so `/demo` runs them in the browser |

Verdicts: 2xx and 3xx are `UP`, or `DEGRADED` if slower than 5 s. 4xx is `DEGRADED`. 5xx, timeouts, DNS, TLS and connection failures are `DOWN`. A site is only `DOWN` when 60% of regions agree. An incident opens after two failed checks in a row and is dated from the first.

If Globalping is unavailable, the check runs from one place and is recorded as `Local`, not as five regions.

See [docs/ENGINE.md](docs/ENGINE.md) for the design.

---

## Notifications

Watchtower supports two notification channel types:

### Email (SMTP)

- Configured via `SMTP_*` environment variables
- Sends formatted HTML emails with monitor name, URL, status, HTTP code, and response time
- Subject lines: `🔴 DOWN: Monitor Name` / `🟢 RECOVERY: Monitor Name`

### Webhook

- Sends a JSON `POST` request to the configured URL with a 10-second timeout
- Payload:
  ```json
  {
    "event": "DOWN" | "RECOVERY" | "BURN",
    "monitor": { "name": "...", "url": "..." },
    "details": { "httpCode": 503, "responseTime": 150 },
    "diagnosis": {
      "cause": "The server is overloaded",
      "evidence": ["Responses had already slowed 2.7x (125 ms to 334 ms) before it failed"],
      "nextSteps": ["Check CPU, memory and connection pool usage."],
      "affected": ["Orders API", "Storefront"]
    },
    "timestamp": "2026-03-07T..."
  }
  ```

Notifications are sent **only on status change** (not on every check), preventing alert fatigue.

---

## Public Status Pages

Users can create public status pages accessible at `/status/<slug>` — no login required.

Each status page shows:
- Overall system status indicator
- Per-service status cards (UP/DOWN/DEGRADED)
- Recent incident history

Configured in Dashboard → Settings → Status Pages. Select which monitors to display and set a custom slug, title, and description.

---

## Dashboard

### Overview (`/dashboard`)

- **Stats cards:** Active monitors, up/total, overall uptime %, average response time, open incidents
- **Aggregate response time chart:** Area chart showing average response times across all monitors, bucketed into 5-minute intervals
- **Monitor list with sparklines:** Each monitor shows an inline area sparkline, uptime %, and average response time
- **Quick actions:** Links to add monitors, configure alerts, manage status pages
- **Recent incidents:** Open incidents with relative timestamps

### Monitors List (`/dashboard/monitors`)

- Create, edit, delete monitors via dialog forms
- Each monitor card shows: status indicator, name, URL, inline sparkline, uptime %, average response time, check interval, last checked
- Click through to monitor detail page

### Monitor Detail (`/dashboard/monitors/:id`)

- **Uptime bar:** 30-slot visual history bar (green/red/yellow segments)
- **Stats:** Status, avg/min/max/P95 response time, region, last check, total checks, created date
- **Response time chart:** Area chart with 24h/7d/30d time range selector
- **Recent checks table:** Status badges, response times, HTTP codes
- **Actions:** Check Now (manual trigger), Pause/Resume
- **Incident sidebar:** Recent incidents with resolution timestamps

### Incidents (`/dashboard/incidents`)

- Manual incident creation with monitor selection
- Status badges with severity color mapping
- Timeline entries with timestamps and messages
- Duration calculation for resolved incidents

### Settings (`/dashboard/settings`)

- Profile management
- Status page CRUD
- Notification channel CRUD (Email / Webhook)
- Security settings

---

## Deployment

### Deploy to Vercel

1. Push the repo to GitHub
2. Import the project in [Vercel](https://vercel.com/)
3. Set all [environment variables](#environment-variables) in Vercel project settings
4. Deploy — Vercel auto-detects Next.js

### Running the checks

On your own machine, a VPS or Render, there is nothing to set up: Watchtower runs its own checks while the server is on. On Vercel, set up the cron job below.

### Cron Configuration (cron-job.org)

Use [cron-job.org](https://cron-job.org/) as the scheduler for `GET /api/cron`.

1. In Vercel, set `CRON_SECRET` to a long random string (for example 40+ chars).
2. Deploy your app and copy the production domain (for example `https://your-app.vercel.app`).
3. Create a free account in cron-job.org.
4. Create a new cron job with:
   - **URL:** `https://your-app.vercel.app/api/cron?secret=YOUR_CRON_SECRET`
   - **Method:** `GET`
   - **Schedule:** every minute (`* * * * *`) or every 2-5 minutes for lower load
   - **Timeout:** 30-60 seconds
5. Save and run a manual test from cron-job.org once.
6. Confirm your app logs show `/api/cron` requests and checks are being recorded.

Notes:
- The endpoint returns `401` when the secret is missing or wrong.
- The same job URL works for any host (Vercel, Railway, Render, VPS) as long as the app is publicly reachable.
- Do not expose your secret in screenshots or public docs.

### Cloudflare Regional Probe Workers

This repo includes a probe worker contract implementation in `cloudflare/probe-worker`.

Use it when you want distributed quorum checks from external probe endpoints instead of local-only probing.

Quick start:

1. Login to Cloudflare CLI:
  - `pnpm dlx wrangler login`
2. Set auth secret per worker env:
  - `pnpm dlx wrangler secret put PROBE_AUTH_TOKEN --config cloudflare/probe-worker/wrangler.toml --env us_east_1`
3. Deploy each configured worker env:
  - `pnpm dlx wrangler deploy --config cloudflare/probe-worker/wrangler.toml --env us_east_1`
  - `pnpm dlx wrangler deploy --config cloudflare/probe-worker/wrangler.toml --env us_west_2`
  - `pnpm dlx wrangler deploy --config cloudflare/probe-worker/wrangler.toml --env eu_west_1`
  - `pnpm dlx wrangler deploy --config cloudflare/probe-worker/wrangler.toml --env ap_south_1`
  - `pnpm dlx wrangler deploy --config cloudflare/probe-worker/wrangler.toml --env ap_southeast_1`
4. Copy the resulting `workers.dev` URLs into `MONITOR_REGION_PROBE_ENDPOINTS`.

Detailed contract and deployment notes are in `cloudflare/probe-worker/README.md`.

---

## Scripts

| Script | Command | Description |
|---|---|---|
| Dev | `pnpm dev` | Start development server |
| Build | `pnpm build` | Production build |
| Start | `pnpm start` | Start production server |
| Lint | `pnpm lint` | Run ESLint |
| Generate | `pnpm prisma generate` | Generate Prisma client |
| Migrate | `pnpm prisma migrate deploy` | Run database migrations |
| DB Push | `pnpm prisma db push` | Push schema without migration |
| Studio | `pnpm prisma studio` | Open Prisma Studio GUI |
| Test | `pnpm test` | Engine tests, no database needed |
| Test DB | `pnpm test:db` | Integration and failure tests against a local Postgres |
| Chaos | `pnpm chaos` | Kill checkers mid-outage and count lost alerts (local Postgres) |
| Load test | `pnpm loadtest` | Scheduling cost from 1,000 to 100,000 monitors (local Postgres) |
| Bench | `pnpm bench` | Diagnosis accuracy and storage comparison |
| Seed | `pnpm seed:demo` | Fill a local database with the demo fleet |
| Backfill | `pnpm backfill` | Rebuild uptime history from v1 check rows |

---

## Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/my-feature`)
3. Commit your changes (`git commit -m 'Add my feature'`)
4. Push to the branch (`git push origin feature/my-feature`)
5. Open a Pull Request

---

## License

This project is open source under the [MIT License](LICENSE).
