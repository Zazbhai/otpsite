# OTPsite setup and migration guide

## Requirements

- Node.js 18 or newer
- MongoDB (a replica set is required for wallet transactions) or MySQL 8+
- A reverse proxy or tunnel forwarding the configured port
- A long random JWT secret and order-history secret

## Install

```bash
git clone https://github.com/Zazbhai/otpsite.git
cd otpsite
npm ci
cp .env.example .env
```

Edit `.env`. For MongoDB, set `MONGO_URI` and leave `DB_TYPE=mongodb` (or omit it). For MySQL, set:

```dotenv
DB_TYPE=mysql
DB_HOST=127.0.0.1
DB_PORT=3306
DB_NAME=otpsite
DB_USER=otpsite
DB_PASS=use-a-long-password
```

Set `JWT_SECRET`, `ORDER_HISTORY_SECRET`, `ADMIN_EMAILS`, `PORT`, and `NODE_ENV`. Keep `.env` private and never commit it.

## Database migration

Run this after configuring `.env` and before starting the production process:

```bash
node scripts/migrate-polling-diagnostics.js
```

The command is safe to run repeatedly. It:

- Adds missing `Orders.provider_order_id`, `server_id`, `next_check_at`, and `poll_lease_until` columns on MySQL.
- Adds the due-order and provider-order indexes.
- Adds the server/external-order index used to detect duplicate provider activations.
- Adds the polling-queue index covering status, schedule, lease, and primary key.
- Creates the `ProviderApiFailures` table and its indexes on MySQL.
- Creates the `ProviderPollFailures` table and its indexes on MySQL.
- Creates the required order, polling-failure, and API-failure indexes on MongoDB.

The application also verifies its model tables during startup. The explicit migration is recommended for an existing production database because it reports changes before the service is restarted. The SQL equivalent for the API failure table is [20261129_polling_diagnostics.sql](../migrations/20261129_polling_diagnostics.sql).

## Start and operate

Development:

```bash
npm start
```

Production with PM2:

```bash
pm2 start server.js --name otpsite --time
pm2 save
pm2 startup
```

After a code update:

```bash
git pull --ff-only origin main
npm ci
node scripts/migrate-polling-diagnostics.js
pm2 restart otpsite --update-env
pm2 logs otpsite
```

The process must be able to reach MongoDB/MySQL and the provider URLs. If MongoDB uses an SRV URI, verify the hostname resolves from the VPS before restarting.

## Polling configuration

`ORDER_POLL_CONCURRENCY` controls the maximum number of provider status requests per Node process. It defaults to 256 and accepts 1-512. A 12-core / 64-GB VPS can start at 256; reduce it if the provider or MongoDB saturates:

```dotenv
ORDER_POLL_CONCURRENCY=256
```

`ORDER_SERVER_CACHE_TTL_MS` keeps provider server settings in process memory between polls to avoid repeated MongoDB lookups. It defaults to 15,000 ms and accepts 1,000–60,000 ms. Admin server saves invalidate the local cache immediately. For a single PM2 process, the default is suitable; with multiple processes, each process has its own cache.

Each server’s **Polling Interval (Sec)** controls its own order schedule. Servers set to **Provider webhook** do not call their Check Status URL. A provider response indicating its client database is temporarily unavailable triggers a short provider-wide cooldown so hundreds of active orders do not immediately retry together.

## Admin diagnostics

Open **Admin → Polling Logs**. The page contains:

- Polling Health: active orders, polling orders, current in-flight polls, due orders, and waiting backlog per server.
- API getNumber Errors: action, server, requesting user, requested service/country, order/request IDs, failure type, HTTP status, and redacted details.
- Provider Polling Failures: status-polling errors filterable by server, date, order ID, and failure type.

The corresponding admin-only endpoints are:

```text
GET /api/admin/polling-health
GET /api/admin/api-failures?action=getNumber
GET /api/admin/polling-logs
```

All three require the normal admin session. API failure records never store API keys, provider URLs, OTPs, or raw provider response bodies.

## Provider and webhook setup

Configure each provider under **Admin → Servers**. Choose exactly one delivery mode:

- **Check Status URL polling**: configure the provider status URL and polling interval.
- **Provider webhook**: configure the webhook secret and give the provider the generated webhook URL. The provider must send `external_order_id` and `otp`; the server maps that external ID to the saved order.

After saving a server, reopen it and confirm the selected delivery mode. Test a number allocation and inspect the order’s external/provider order ID before sending production traffic.

## Verification

```bash
npm test
```

The suite uses `--test-force-exit` and covers admin diagnostics, polling scheduling, webhook delivery, wallet/refund behavior, and provider error redaction.
