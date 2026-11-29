// Always route test DB connections directly to Postgres (port 5433), bypassing
// PgBouncer (port 5432). Two reasons:
//   1. A local Windows Postgres on port 5432 races Docker's PgBouncer for the
//      same host port — tests would land on the wrong server randomly.
//   2. The kill-redis chaos test fires 200 concurrent API requests that can
//      saturate PgBouncer's MAX_CLIENT_CONN:200, blocking the test's own
//      pool.query. Going directly to Postgres sidesteps that entirely.
// We force-replace :5432 rather than using ??= so that a pre-set DATABASE_URL
// (system env var or .env) also gets redirected.
process.env['DATABASE_URL'] = (
  process.env['DATABASE_URL'] ?? 'postgres://webhooks:webhooks@localhost:5432/webhooks'
).replace('localhost:5432', 'localhost:5433');
process.env['REDIS_URL'] ??= 'redis://localhost:6379';
