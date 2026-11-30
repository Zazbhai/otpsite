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

`ORDER_POLL_CONCURRENCY` controls the maximum number of simultaneous background order checks per Node process. It defaults to 256 and accepts 1-4096. The watcher fetches at most 256 rows per database batch and refills free slots after completions. A 12-core / 64-GB VPS can start at 256; reduce it if the provider or MongoDB saturates:

```dotenv
ORDER_POLL_CONCURRENCY=256
```

Size polling from actual demand: `required checks/s = active polling orders / interval seconds`. Estimate simultaneous slots as `required checks/s * average full check duration in seconds`, allowing headroom. For 6,174 orders at 3 seconds, demand is 2,058 checks/s. At a 500ms full cycle this needs about 1,029 concurrent slots; at 2 seconds it needs about 4,116. RAM alone cannot reduce provider response times or database work.

Polling Health shows required checks/s and recent full-cycle timings from the serving Node process (including database work). These timing samples are held in memory, cover up to 60 seconds, and are not cluster-wide HTTP request counters. Multiple processes may display different samples. A large persistent backlog means the requested cadence is not being met. Increase concurrency gradually only while throughput improves and provider errors/database CPU remain acceptable; otherwise increase the interval or use provider webhooks. Provider-wide cooldowns still apply after rate limits or database-unavailable responses. Multiple workers share database leases so they do not intentionally poll the same activation concurrently.

If the website also becomes slow, keep concurrency bounded rather than increasing it further. The application coalesces due-queue refills to at most ten queries per second per process and reads only scheduling fields as plain objects. An ordinary waiting or transient-failure check uses one lease claim and one combined bookkeeping/schedule release; OTP persistence, cancellation and refund paths retain their state checks. These changes reduce database work but do not guarantee the configured interval under overload. The analytics endpoint shares in-flight computations and caches each selected period for ten seconds per process, so dashboard totals may lag by up to ten seconds after a completed snapshot. Failed analytics builds are not cached.

Run `node scripts/migrate-polling-diagnostics.js` when upgrading to install the additive `idx_orders_user_provider` index for user-scoped provider-ID status reads. Startup also ensures this index exists. The `getStatus` and `getStatusV2` read paths fetch only reference/status/OTP fields. Polling Health displays provider HTTP duration separately from the full cycle, which also includes database work; a large gap suggests examining database queues and query plans rather than increasing network concurrency.

MongoDB uses the distinct name `idx_orders_user_provider_created_desc` for `{ user_id: 1, provider_order_id: 1, createdAt: -1 }`. Older deployments may already have `idx_orders_user_provider` with another key pattern; the application and migration preserve it and reuse an equivalent full index if one already exists under any name. No index needs to be dropped to resolve the old-name startup conflict.

`ORDER_SERVER_CACHE_TTL_MS` keeps provider server settings in process memory between polls to avoid repeated MongoDB lookups. It defaults to 15,000 ms and accepts 1,000–60,000 ms. Admin server saves invalidate the local cache immediately. For a single PM2 process, the default is suitable; with multiple processes, each process has its own cache.

Each server’s **Polling Interval (Sec)** controls its own order schedule. Servers set to **Provider webhook** do not call their Check Status URL. A provider response indicating its client database is temporarily unavailable triggers a short provider-wide cooldown so hundreds of active orders do not immediately retry together.

## Admin diagnostics

Number allocation reads current service/server configuration and customer
discounts without a separate read-only transaction. Website service and discount
lookups run in parallel. MongoDB allocation reads use plain projected objects;
wallet reservation and order/ledger finalization still commit transactionally
before a successful number response. Concurrent API authentication requests
share only an in-flight database lookup, with no completed balance or ban cache.

Provider polling preserves the full SMS in the existing OTP/history fields.
For JSON providers, full SMS/message fields take precedence over a separate
numeric OTP code. `getStatus` returns `STATUS_OK:<full SMS>` and `getStatusV2`
returns the same content for each order. Existing orders that saved only a code
cannot reconstruct message text the provider did not previously save.

Polling Health also shows **Polled at least once** for currently active orders.
This uses the durable `last_provider_poll_at` field, recorded only after an
actual provider request finishes (including failed responses/timeouts).
Cooldown short-circuits, webhook deliveries and scheduling-only passes do not
count. Older orders remain unverified until a real poll runs after deployment;
the migration deliberately does not infer coverage from `last_check_at`.
**OK** means every active polling order in that server's coverage snapshot has
this evidence; it does not mean every response succeeded or the interval is met.
Webhook servers show N/A and empty servers do not receive an OK badge.
MongoDB adds the field as orders are polled. Existing MySQL installations add
the nullable column via startup or `npm run db:migrate:polling`.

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
