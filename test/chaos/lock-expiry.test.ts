import { describe, it, expect, afterAll } from 'vitest';

// Promotes test/integration/lock-expiry.test.ts's scenario into the chaos
// harness, with the audit invariants checked at the end — same mechanics
// (steal the lock key right after acquire, well before the heartbeat's
// first tick, rather than racing a real TTL), see that file for the
// reasoning on timing.
process.env['LOCK_HEARTBEAT_INTERVAL_MS'] = '200';

describe('chaos: lock expiry mid-delivery', () => {
  // Lifted to describe scope so afterAll can clean up even if the test body throws.
  let endpointId: string | undefined;
  let eventId: string | undefined;
  let deliveryId: string | undefined;

  afterAll(async () => {
    delete process.env['LOCK_HEARTBEAT_INTERVAL_MS'];
    // Clean up DB rows so a stuck delivery (status=DELIVERING) from a failed
    // run doesn't trip I4 on the next `pnpm test:chaos` run. Must delete in
    // FK order: attempts + transitions → delivery → event → endpoint.
    const { pool } = await import('../../src/db/pool.js');
    if (deliveryId) {
      await pool.query(`DELETE FROM delivery_attempts WHERE delivery_id = $1`, [deliveryId]).catch(() => undefined);
      await pool.query(`DELETE FROM delivery_transitions WHERE delivery_id = $1`, [deliveryId]).catch(() => undefined);
      await pool.query(`DELETE FROM deliveries WHERE id = $1`, [deliveryId]).catch(() => undefined);
    }
    if (eventId) {
      await pool.query(`DELETE FROM events WHERE id = $1`, [eventId]).catch(() => undefined);
    }
    if (endpointId) {
      await pool.query(`DELETE FROM endpoints WHERE id = $1`, [endpointId]).catch(() => undefined);
    }
  });

  it('LOCK_LOST then a later successful attempt, never a corrupt status, invariants hold', async () => {
    // Dynamic imports keep config.ts from evaluating before
    // process.env['LOCK_HEARTBEAT_INTERVAL_MS'] is set at module body level
    // above (line 9). Static imports resolve before module body runs, so
    // assertInvariants must be imported here rather than at the top of the file.
    const { pool } = await import('../../src/db/pool.js');
    const { redis } = await import('../../src/redis/client.js');
    const { lockKey } = await import('../../src/redis/lock.js');
    const { processDelivery } = await import('../../src/worker/processor.js');
    const { RECEIVER_BASE_URL, TEST_SIGNING_SECRET } = await import('../integration/helpers.js');
    const { assertInvariants } = await import('./assertions.js');

    const ep = await pool.query<{ id: string }>(
      `INSERT INTO endpoints (client_id, url, signing_secret)
       VALUES ('chaos-lock-expiry-test', $1, $2)
       RETURNING id`,
      [`${RECEIVER_BASE_URL}/timeout/3000`, TEST_SIGNING_SECRET],
    );
    endpointId = ep.rows[0]!.id;

    const ev = await pool.query<{ id: string }>(
      `INSERT INTO events (client_id, idempotency_key, event_type, payload)
       VALUES ('chaos-lock-expiry-test', $1, 'test.event', '{}')
       RETURNING id`,
      [`chaos-lock-expiry-${Date.now()}`],
    );
    eventId = ev.rows[0]!.id;

    const dl = await pool.query<{ id: string }>(
      `INSERT INTO deliveries (event_id, endpoint_id, status, enqueued)
       VALUES ($1, $2, 'PENDING', true)
       RETURNING id`,
      [eventId, endpointId],
    );
    deliveryId = dl.rows[0]!.id;

    await pool.query(
      `INSERT INTO delivery_transitions (delivery_id, from_status, to_status, actor, reason)
       VALUES ($1, NULL, 'PENDING', 'api', 'created')`,
      [deliveryId],
    );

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

    await redis.del(lockKey(deliveryId));

    const fakeJob2 = { data: { deliveryId }, attemptsMade: 1 } as unknown as Parameters<
      typeof processDelivery
    >[0];
    await processDelivery(fakeJob2);

    const finalStatus = await pool.query<{ status: string }>(
      `SELECT status FROM deliveries WHERE id = $1`,
      [deliveryId],
    );
    expect(finalStatus.rows[0]!.status).toBe('DELIVERED');

    await assertInvariants();
  }, 90_000);
});
