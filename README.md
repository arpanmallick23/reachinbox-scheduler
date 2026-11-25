# ReachInbox Scheduler — Production-Grade Distributed Email Dispatcher

A robust, enterprise-grade distributed email scheduling and dispatch engine built to satisfy all requirements of the ReachInbox Hiring Assignment.

Built with **Node.js, TypeScript, Express, React 18, Tailwind CSS, BullMQ, Redis, PostgreSQL (Prisma ORM), Elasticsearch, and Docker**.

---

## Architecture Overview

```
                          ┌──────────────────────────┐
                          │   React 18 + Vite UI    │
                          │   (Tailwind, Google Auth)│
                          └────────────┬─────────────┘
                                       │ HTTP / REST
                                       ▼
                          ┌──────────────────────────┐
                          │ Express API (TypeScript) │
                          └─────┬──────────────┬─────┘
                                │              │
            1. Atomic Schedule  │              │ 2. Polling Batch
               & Outbox Event   │              │    (SKIP LOCKED)
                                ▼              ▼
                    ┌───────────────────────────────┐
                    │  PostgreSQL (Database Source) │
                    │  - Users, Senders, Schedules  │
                    │  - Transactional Outbox Table │
                    │  - Durable Indexing Events    │
                    │  - Delivery Attempts History  │
                    └───────────────────────────────┘
                                       │
                         Outbox Dispatcher Service
                                       │
                                       ▼
                    ┌───────────────────────────────┐
                    │ BullMQ Queue (Redis with AOF) │
                    │  - Delayed Job State Machine  │
                    │  - Zero Cron-Based Scheduling │
                    └──────────────┬────────────────┘
                                   │
                         Workers (Concurrency = 5)
                                   │
            ┌──────────────────────┴──────────────────────┐
            ▼                                             ▼
┌───────────────────────┐                     ┌───────────────────────┐
│ Redis Lua Rate Limiter│                     │ Nodemailer / Ethereal │
│ - Sliding 1hr Window  │                     │ - Live SMTP Delivery  │
│ - Min Interval Spacing│                     │ - Message ID & Preview│
└───────────┬───────────┘                     └───────────┬───────────┘
            │                                             │
            ▼ (Exceeded)                                  ▼ (Success)
┌───────────────────────┐                     ┌───────────────────────┐
│ Slack Alerts & Webhook│                     │ Elasticsearch Engine  │
│ - 1hr Dedup Bucket    │                     │ - Search & Filter     │
│ - Real OAuth Connect  │                     │ - Outage Recovery     │
└───────────────────────┘                     └───────────────────────┘
```

---

## Key Features & Assignment Compliance

### 1. No Cron Schedulers
- **Zero cron jobs or interval-based bulk sweeps** for dispatching.
- Schedules are registered with millisecond precision via **BullMQ delayed jobs backed by Redis**.
- Even across server or worker restarts, Redis preserves and triggers jobs exactly when their timestamp matures.

### 2. Transactional Outbox & Zero Job Loss
- Schedules and their initial dispatch events are persisted within an **atomic PostgreSQL transaction**.
- An asynchronous **Outbox Dispatcher** drains pending outbox events using `SELECT ... FOR UPDATE SKIP LOCKED`, preventing race conditions across concurrent application instances.
- If the application crashes before Redis ingestion, the outbox event remains `PENDING` and is safely picked up upon restart.

### 3. Redis Persistence & AOF Durability
- Configured with `appendonly yes` and volume persistence (`redis_data:/data`) in `docker-compose.yml`.
- Multi-Part AOF guarantees zero data loss across container or system restarts.

### 4. Sliding Window Rate Limiting (Redis + Lua)
- Atomic Lua script evaluates two rate bounds atomically:
  1. **Hourly Limit per Sender** (e.g., 100 emails/hour).
  2. **Minimum Send Interval** between consecutive dispatches for the same sender (e.g., 2000ms).
- When throttled, jobs are safely rescheduled with versioned job IDs (`${scheduleId}-v${retryCount}`) without dropping messages or spamming workers.

### 5. Multi-Tenant Isolation & Security
- Strict row-level ownership enforcement across all endpoints (`userId` checks on schedules, senders, and Slack configurations).
- AES-256-GCM token encryption for sensitive OAuth tokens in PostgreSQL.
- Google OAuth token validation (Audience, Issuer, Email Verified) using Google Auth Library.

### 6. Elasticsearch Search with Resilient Outbox Indexing
- Search by subject or recipient email with full fallback to PostgreSQL if Elasticsearch is unavailable.
- Staged indexing events ensure emails marked `SENT` in PostgreSQL are guaranteed to be indexed eventually, even if Elasticsearch is down during delivery.

### 7. Real Slack OAuth & Deduplicated Throttling Alerts
- Full Slack OAuth v2 integration (Connect, select channel, disconnect, and reconnect).
- Sliding 1-hour Redis deduplication window prevents alerting storms when a sender hits their rate limit repeatedly.

### 8. Frontend UI (Figma Aligned)
- Built with React, Vite, Tailwind CSS, and Lucide icons.
- Scheduled and Sent emails tables with pagination, live search, and Ethereal preview links.
- Recipient email parser handling commas, newlines, and CSV file uploads with duplicate removal.
- Modal for scheduling emails with custom sender selection, date/time picker, and rate limit configuration.

---

## Getting Started

### Prerequisites
- Node.js (v20+ recommended)
- Docker & Docker Desktop (for Redis and Elasticsearch)
- PostgreSQL 15+ (local or container)

### 1. Environment Setup
Copy `.env.example` to `.env` in the project root:
```bash
cp .env.example .env
```
Fill in your configuration:
- `DATABASE_URL`: PostgreSQL connection string (e.g., `postgresql://postgres:password@localhost:5433/reachinbox_scheduler?schema=public`)
- `GOOGLE_CLIENT_ID` & `GOOGLE_CLIENT_SECRET`: From Google Cloud Console OAuth 2.0 Web Application client.
- `SLACK_CLIENT_ID` & `SLACK_CLIENT_SECRET`: From Slack App Portal (OAuth & Permissions with scopes `chat:write`, `channels:read`, `groups:read`, `incoming-webhook`).
- `TOKEN_ENCRYPTION_KEY`: 32-byte hex string (64 characters) used for AES-256-GCM encryption of Slack tokens.
- `SMTP_*`: Optional custom SMTP credentials. If left blank, the application automatically provisions an ephemeral Ethereal test account on the fly and logs the preview link for every sent email.

---

## Assumptions, Limitations & Production Considerations

1. **Email Delivery via Ethereal SMTP**:
   - For demo and evaluation purposes, dispatches route through Ethereal Email. In production, swap `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, and `SMTP_PASS` for your production mail provider (e.g. AWS SES, SendGrid, Mailgun) without code changes.
2. **Worker Concurrency & Lock Duration**:
   - The default worker concurrency is set to 5 with a 30-second BullMQ lock duration and 30-second stalled check interval. In high-volume multi-node deployments, concurrency can be scaled horizontally across container replicas sharing the same Redis instance.
3. **Elasticsearch Fallback**:
   - PostgreSQL remains the authoritative source of truth. If Elasticsearch is unreachable during delivery or search, the system stages indexing events into PostgreSQL and transparently falls back to PostgreSQL ILIKE queries so user searches never fail.
4. **Rate Limit Scope**:
   - Rate limiting is enforced per sender email account (sliding 1-hour window and minimum delay between consecutive emails) using atomic Redis Lua scripts to ensure consistency across concurrent workers.

### 2. Start Supporting Infrastructure
Start Redis (with AOF) and Elasticsearch:
```bash
docker compose up -d
```

### 3. Run Database Migrations
```bash
cd apps/backend
npx prisma migrate deploy
cd ../..
```

### 4. Build the Monorepo
```bash
npm run build
```

### 5. Run the Application
In separate terminal sessions:
```bash
# Terminal 1: Backend Server (Port 4000)
npm run dev:backend

# Terminal 2: Frontend Dev Server (Port 5173)
npm run dev:frontend
```

---

## Running Verification Tests

Run the full integration test suite:
```bash
# 1. End-to-End Reliability Test
npx tsx apps/backend/src/test-phase7-e2e.ts

# 2. Redis AOF Persistence Test
npx tsx apps/backend/src/test-redis-aof-restart.ts

# 3. Tenant Isolation & Access Control Audit
npx tsx apps/backend/src/test-tenant-isolation.ts

# 4. Outbox Concurrency & Interruption Recovery Test
npx tsx apps/backend/src/test-outbox-concurrency.ts

# 5. SMTP Failure Scenarios & Terminal Retries Test
npx tsx apps/backend/src/test-smtp-scenarios.ts

# 6. Elasticsearch Outage & Durable Recovery Test
npx tsx apps/backend/src/test-es-outage-recovery.ts

# 7. Slack Lifecycle & Search Test
npx tsx apps/backend/src/test-slack-search.ts
```

---

## Monorepo Layout
- `apps/backend`: Express API, BullMQ queues, workers, rate-limiter, and background recovery services.
- `apps/frontend`: React 18, Vite, Tailwind CSS dashboard and scheduling modals.
- `packages/shared`: Shared TypeScript types, schemas, and DTOs.
