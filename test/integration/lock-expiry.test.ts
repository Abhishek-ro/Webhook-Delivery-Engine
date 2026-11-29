import { describe, it, expect, afterAll } from 'vitest';

// Must be set before anything that (transitively) imports shared/config.ts
// loads — config.ts parses process.env once and freezes the result. With
// the default 20s heartbeat interval, a heartbeat tick would never land
// inside this test's request window, so the lock-loss path could never be
// exercised; shrinking it here only affects *this test process*, not the
// worker containers in docker-compose.yml, which read their own env.
process.env['LOCK_HEARTBEAT_INTERVAL_MS'] = '200';

// This test calls processDelivery() directly rather than going through the
// HTTP API + a real worker container (contrast with happy/retry/duplicate,
// which assume `docker compose up`). That's deliberate: forcing a lock loss
// deterministically means controlling exactly when the lock key changes
// out from under the heartbeat, which is only possible if this process is
// the one doing the delivering.
describe('lock expiry mid-delivery', () => {
  // Defensive: if vitest reuses this worker process for another test file,
  // don't leave a shrunk heartbeat interval lying around in process.env for
  // some future test to trip over. Harmless today (no other file calls
  // processDelivery in-process) but cheap to clean up.
  afterAll(() => {
    delete process.env['LOCK_HEARTBEAT_INTERVAL_MS'];
  });

  it('produces a LOCK_LOST attempt, then a later successful attempt, never a corrupt status', async () => {
    const { pool } = await import('../../src/db/pool.js');
    const { redis } = await import('../../src/redis/client.js');
    const { lockKey } = await import('../../src/redis/lock.js');
    const { processDelivery } = await import('../../src/worker/processor.js');
    const { RECEIVER_BASE_URL } = await import('./helpers.js');

    const ep = await pool.query<{ id: string }>(
      `INSERT INTO endpoints (client_id, url, signing_secret)
       VALUES ('lock-expiry-test', $1, 'whsec_test_receiver_secret')
       RETURNING id`,
      [`${RECEIVER_BASE_URL}/timeout/3000`],
    );
    const endpointId = ep.rows[0]!.id;

    const ev = await pool.query<{ id: string }>(
      `INSERT INTO events (client_id, idempotency_key, event_type, payload)
       VALUES ('lock-expiry-test', $1, 'test.event', '{}')
       RETURNING id`,
      [`lock-expiry-${Date.now()}`],
    );
    const eventId = ev.rows[0]!.id;

    const dl = await pool.query<{ id: string }>(
      `INSERT INTO deliveries (event_id, endpoint_id, status, enqueued)
       VALUES ($1, $2, 'PENDING', true)
       RETURNING id`,
      [eventId, endpointId],
    );
    const deliveryId = dl.rows[0]!.id;

    await pool.query(
      `INSERT INTO delivery_transitions (delivery_id, from_status, to_status, actor, reason)
       VALUES ($1, NULL, 'PENDING', 'api', 'created')`,
      [deliveryId],
    );

    // Attempt 1: steal the lock key almost immediately — well before the
    // first 200ms heartbeat tick — so that tick's extend() deterministically
    // sees a token mismatch and aborts. The receiver's 3s delay gives a
    // wide margin between "lock stolen at ~50ms" and "request would have
    // finished at 3000ms".
    const fakeJob1 = { data: { deliveryId }, attemptsMade: 0 } as unknown as Parameters<
      typeof processDelivery
    >[0];
    const delivering = processDelivery(fakeJob1);
    await new Promise((r) => setTimeout(r, 50));
    await redis.set(lockKey(deliveryId), 'stolen-by-someone-else');

    await expect(delivering).rejects.toThrow();

    const afterFirst = await pool.query<{ outcome: string }>(
      `SELECT outcome FROM delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_number ASC`,
      [deliveryId],
    );
    expect(afterFirst.rows.map((r) => r.outcome)).toEqual(['LOCK_LOST']);

    const statusAfterFirst = await pool.query<{ status: string }>(
      `SELECT status FROM deliveries WHERE id = $1`,
      [deliveryId],
    );
    expect(statusAfterFirst.rows[0]!.status).toBe('FAILED');

    // Clean up the sentinel "someone else's" lock — simulates that
    // imaginary other worker finishing and releasing it — so attempt 2 can
    // acquire fresh.
    await redis.del(lockKey(deliveryId));

    // Attempt 2: same delivery, fresh lock — should now go through cleanly.
    const fakeJob2 = { data: { deliveryId }, attemptsMade: 1 } as unknown as Parameters<
      typeof processDelivery
    >[0];
    await processDelivery(fakeJob2);

    const afterSecond = await pool.query<{ outcome: string }>(
      `SELECT outcome FROM delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_number ASC`,
      [deliveryId],
    );
    expect(afterSecond.rows.map((r) => r.outcome)).toEqual(['LOCK_LOST', 'SUCCESS']);
    expect(afterSecond.rows.filter((r) => r.outcome === 'SUCCESS')).toHaveLength(1);

    const finalStatus = await pool.query<{ status: string }>(
      `SELECT status FROM deliveries WHERE id = $1`,
      [deliveryId],
    );
    expect(finalStatus.rows[0]!.status).toBe('DELIVERED');
  }, 30_000);
});
