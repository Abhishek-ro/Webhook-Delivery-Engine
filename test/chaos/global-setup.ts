import { beforeAll } from 'vitest';

// Runs before every chaos test FILE (vitest executes setupFiles before each
// file, not just once for the suite). This ensures no worker containers are
// left paused from a previous test or a previous `pnpm test:chaos` session —
// a single paused container silently starves every test that needs live
// workers (deliveries stay PENDING, nothing ever processes).
//
// The pattern that breaks without this:
//   1. stall-job pauses worker-1 and throws before unpausing.
//   2. Next `pnpm test:chaos` run: double-processing is first (alphabetically),
//      fires a delivery into a dead queue, waitForStatus times out after 20s.
//   3. kill-redis: same problem, times out after 180s.
//
// IMPORTANT: compose.js is imported DYNAMICALLY inside beforeAll, not at the
// top of this file. Static imports in setupFiles evaluate BEFORE the test
// file's module body runs. lock-expiry.test.ts sets
// process.env['LOCK_HEARTBEAT_INTERVAL_MS'] = '200' at its module body level
// so that config.ts picks up the right value — but a static import of
// compose.js here would transitively load redis/client.js → config.ts with
// the default (20 000 ms), before lock-expiry's module body can override it.
// Dynamic import inside beforeAll runs AFTER the test file's module body, so
// config.ts sees the '200' value. ✓
//
// unpauseContainer on a non-paused container returns a Docker error,
// which .catch() swallows — safe to call unconditionally.
//
// API + receiver health check: kill-redis kills Redis for 10s. ioredis queues
// all pending API commands with maxRetriesPerRequest=null, so when Redis
// comes back 200 in-flight requests flush simultaneously — a thundering herd
// that can briefly overwhelm Node.js and leave the API container in a crashed
// state. docker-compose.yml now has restart:on-failure for the api service,
// but the restart takes a few seconds. Poll /v1/endpoints (cheap 405) until
// the API is actually accepting connections before the next test file starts.
async function waitForHttp(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(2_000) });
      return; // any HTTP response (even 4xx) means the server is up
    } catch {
      // connection refused / timeout — server not ready yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for ${url} to become healthy`);
}

beforeAll(async () => {
  const { serviceContainerIds, unpauseContainer } = await import('./compose.js');
  const ids = await serviceContainerIds('worker');
  await Promise.all(ids.map((id) => unpauseContainer(id).catch(() => undefined)));

  const API_BASE_URL = process.env['API_BASE_URL'] ?? 'http://localhost:3000';
  const RECEIVER_BASE_URL = process.env['RECEIVER_BASE_URL'] ?? 'http://localhost:4000';

  await Promise.all([
    waitForHttp(`${API_BASE_URL}/v1/endpoints`),
    waitForHttp(`${RECEIVER_BASE_URL}/_requests`),
  ]);
});
