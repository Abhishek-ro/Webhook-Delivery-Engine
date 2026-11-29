import { describe, it, expect } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { registerEndpoint, postEvent, resetReceiver } from '../integration/helpers.js';
import { killService, startService } from './compose.js';
import { assertInvariants } from './assertions.js';

const EVENT_COUNT = 200;
const KILL_DURATION_MS = 10_000;

describe('chaos: kill Redis mid-run', () => {
  it('200 events in flight survive a 10s Redis outage — none lost, all eventually DELIVERED', async () => {
    await resetReceiver();
    const clientId = `chaos-kill-redis-${Date.now()}`;
    const endpoint = await registerEndpoint({ clientId, path: '/ok' });

    // Fire all 200 without waiting for each.
    //
    // Some POSTs will get ECONNRESET: when Redis dies mid-flight the
    // memoTtl-wrapped getJobCounts() call rejects (it was in-flight, not
    // safely queued offline), which propagates through all 200 concurrent
    // isOverloaded() waiters and causes Fastify to attempt error responses
    // on already-stressed connections.  The idempotency key makes retries
    // safe, so we retry with 500 ms backoff until the call lands — every
    // event must exist in Postgres by the time we check the count.
    const postWithRetry = async (i: number) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await postEvent({ endpointId: endpoint.id, idempotencyKey: `${clientId}-${i}` });
        } catch (err) {
          if (attempt >= 25) {
            console.error(`chaos kill-redis: POST ${i} gave up after 25 attempts`, err);
            return null;
          }
          console.error(`chaos kill-redis: POST ${i} retrying (attempt ${attempt + 1})`, err);
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    };
    const postPromises = Array.from({ length: EVENT_COUNT }, (_, i) => postWithRetry(i));

    await new Promise((r) => setTimeout(r, 300));
    await killService('redis');
    await new Promise((r) => setTimeout(r, KILL_DURATION_MS));
    await startService('redis');

    await Promise.all(postPromises);

    // "Missing not": every event this test created must exist, regardless
    // of whether its own POST response was fast, slow, or (logged but)
    // failed outright.
    //
    // Retry wrapper: when Redis revives, ~150 simultaneously unblocked API
    // requests create a thundering herd on PgBouncer. The test pool connects
    // directly to Postgres (port 5433, see test/setup.ts) to bypass PgBouncer
    // saturation, but we still wait 5s first for Docker's network to stabilise
    // after the Redis container restart, then give up to 10 retries × 3s.
    await new Promise((r) => setTimeout(r, 5_000));
    let eventCount = 0;
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        const totalEvents = await pool.query<{ count: string }>(
          `SELECT count(*) FROM events WHERE client_id = $1`,
          [clientId],
        );
        eventCount = Number(totalEvents.rows[0]!.count);
        break;
      } catch (err) {
        if (attempt === 9) throw err;
        await new Promise((r) => setTimeout(r, 3_000));
      }
    }
    expect(eventCount).toBe(EVENT_COUNT);

    // "All eventually DELIVERED": drained by ordinary retries for anything
    // that enqueued before/after the outage, and by the reconciler (after
    // RECONCILER_GRACE_SECONDS) for anything whose enqueueDelivery call hit
    // Redis-down and got silently dropped per the try/catch in events.ts.
    const deadline = Date.now() + 180_000;
    let remaining = EVENT_COUNT;
    while (Date.now() < deadline) {
      try {
        const result = await pool.query<{ count: string }>(
          `SELECT count(*) FROM deliveries d
           JOIN events e ON e.id = d.event_id
           WHERE e.client_id = $1 AND d.status = 'DELIVERED'`,
          [clientId],
        );
        remaining = EVENT_COUNT - Number(result.rows[0]!.count);
        if (remaining === 0) break;
      } catch {
        // Transient PgBouncer connection error — the 2s sleep below is
        // enough recovery time; the deadline loop will retry naturally.
      }
      await new Promise((r) => setTimeout(r, 2_000));
    }
    expect(remaining).toBe(0);

    // Duplicates to the receiver are allowed here (a delivery enqueued
    // twice — once normally, once by the reconciler racing the outage — is
    // a tolerated at-least-once duplicate, not a bug); only the Postgres
    // side has a zero-tolerance bar, which assertInvariants checks.
    await assertInvariants();
  }, 360_000);
});
