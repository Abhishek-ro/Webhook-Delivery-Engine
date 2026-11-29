import { describe, it, expect } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { redis } from '../../src/redis/client.js';
import { checkState } from '../../src/redis/circuitBreaker.js';
import { processDelivery } from '../../src/worker/processor.js';
import { RECEIVER_BASE_URL, TEST_SIGNING_SECRET, receiverRequests, resetReceiver } from './helpers.js';

// Calls processDelivery directly, in-process, the same way dlq.test.ts and
// lock-expiry.test.ts do — driving 20+ real HTTP failures through the live
// worker containers would mean fighting BullMQ's own retry scheduling for
// no benefit; the thing under test is the breaker's Redis state machine and
// processor.ts's wiring to it, not BullMQ.

async function setupDelivery(clientId: string, path: string): Promise<{ deliveryId: string; endpointId: string }> {
  const ep = await pool.query<{ id: string }>(
    `INSERT INTO endpoints (client_id, url, signing_secret) VALUES ($1, $2, $3) RETURNING id`,
    [clientId, `${RECEIVER_BASE_URL}${path}`, TEST_SIGNING_SECRET],
  );
  const endpointId = ep.rows[0]!.id;

  const ev = await pool.query<{ id: string }>(
    `INSERT INTO events (client_id, idempotency_key, event_type, payload) VALUES ($1, $2, 'test.event', '{}') RETURNING id`,
    [clientId, `${clientId}-${Date.now()}`],
  );
  const eventId = ev.rows[0]!.id;

  const dl = await pool.query<{ id: string }>(
    `INSERT INTO deliveries (event_id, endpoint_id, status, enqueued) VALUES ($1, $2, 'PENDING', true) RETURNING id`,
    [eventId, endpointId],
  );
  const deliveryId = dl.rows[0]!.id;

  await pool.query(
    `INSERT INTO delivery_transitions (delivery_id, from_status, to_status, actor, reason) VALUES ($1, NULL, 'PENDING', 'api', 'created')`,
    [deliveryId],
  );

  return { deliveryId, endpointId };
}

async function attempt(deliveryId: string, attemptsMade: number): Promise<void> {
  const fakeJob = { data: { deliveryId }, attemptsMade } as unknown as Parameters<typeof processDelivery>[0];
  await processDelivery(fakeJob).catch(() => {});
}

describe('circuit breaker', () => {
  it('20 failures open the breaker; CIRCUIT_OPEN attempts never reach the endpoint; a successful probe closes it', async () => {
    // 20 real HTTP calls through Docker + 2 DB transactions per call on
    // Docker Desktop (Windows) can add up past 30 s; 60 s gives enough
    // headroom without the test losing all diagnostic value.
    await resetReceiver();
    const { deliveryId, endpointId } = await setupDelivery('breaker-close-test', '/fail/503');

    for (let i = 0; i < 20; i++) {
      await attempt(deliveryId, i);
    }
    expect(await checkState(endpointId)).toBe('open');

    // 21st attempt: breaker open, must fail fast without touching the receiver.
    await attempt(deliveryId, 20);

    const afterOpen = await pool.query<{ outcome: string }>(
      `SELECT outcome FROM delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_number ASC`,
      [deliveryId],
    );
    expect(afterOpen.rows).toHaveLength(21);
    expect(afterOpen.rows[20]!.outcome).toBe('CIRCUIT_OPEN');

    const requestsAfterOpen = await receiverRequests(deliveryId);
    expect(requestsAfterOpen).toHaveLength(20); // the 21st (CIRCUIT_OPEN) attempt never reached the receiver

    // Simulate the open flag's TTL expiring, and fix the endpoint before the probe lands.
    await redis.del(`wh:cb:${endpointId}:open`);
    await pool.query(`UPDATE endpoints SET url = $2 WHERE id = $1`, [
      endpointId,
      `${RECEIVER_BASE_URL}/ok`,
    ]);

    await attempt(deliveryId, 21); // the probe

    expect(await checkState(endpointId)).toBe('closed');
    const requestsAfterProbe = await receiverRequests(deliveryId);
    expect(requestsAfterProbe).toHaveLength(21); // exactly one new (probe) request

    const finalStatus = await pool.query<{ status: string }>(`SELECT status FROM deliveries WHERE id = $1`, [
      deliveryId,
    ]);
    expect(finalStatus.rows[0]!.status).toBe('DELIVERED');
  }, 60_000);

  it('a failed probe re-opens the breaker immediately, without waiting for 20 more failures', async () => {
    await resetReceiver();
    const { deliveryId, endpointId } = await setupDelivery('breaker-reopen-test', '/fail/503');

    for (let i = 0; i < 20; i++) {
      await attempt(deliveryId, i);
    }
    expect(await checkState(endpointId)).toBe('open');

    await redis.del(`wh:cb:${endpointId}:open`); // simulate TTL expiry — endpoint is left broken this time
    await attempt(deliveryId, 20); // the probe — still hits /fail/503, fails

    expect(await checkState(endpointId)).toBe('open'); // re-opened from a single probe failure

    const requests = await receiverRequests(deliveryId);
    expect(requests).toHaveLength(21); // 20 original failures + 1 probe, nothing more
  }, 30_000);
});
