import { describe, it, expect, afterAll, vi } from 'vitest';

// Must be set before anything that (transitively) imports shared/config.ts
// loads. Only affects this test process — the live worker containers read
// their own RL_MAX_INFLIGHT (default 50) and are untouched.
process.env['RL_MAX_INFLIGHT'] = '1';

describe('per-endpoint rate limit', () => {
  afterAll(() => {
    delete process.env['RL_MAX_INFLIGHT'];
  });

  it('a rate-limited pickup writes zero delivery_attempts/delivery_transitions rows, and both deliveries eventually DELIVER', async () => {
    const { pool } = await import('../../src/db/pool.js');
    const { processDelivery } = await import('../../src/worker/processor.js');
    const { RECEIVER_BASE_URL, TEST_SIGNING_SECRET } = await import('./helpers.js');

    const ep = await pool.query<{ id: string }>(
      `INSERT INTO endpoints (client_id, url, signing_secret)
       VALUES ('ratelimit-test', $1, $2)
       RETURNING id`,
      [`${RECEIVER_BASE_URL}/timeout/2000`, TEST_SIGNING_SECRET],
    );
    const endpointId = ep.rows[0]!.id;

    async function makeDelivery(): Promise<string> {
      const ev = await pool.query<{ id: string }>(
        `INSERT INTO events (client_id, idempotency_key, event_type, payload)
         VALUES ('ratelimit-test', $1, 'test.event', '{}')
         RETURNING id`,
        [`ratelimit-${Date.now()}-${Math.random()}`],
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
      return deliveryId;
    }

    const deliveryIdA = await makeDelivery();
    const deliveryIdB = await makeDelivery();

    function fakeJob(deliveryId: string) {
      return {
        data: { deliveryId },
        attemptsMade: 0,
        moveToDelayed: vi.fn().mockResolvedValue(undefined),
      } as unknown as Parameters<typeof processDelivery>[0];
    }

    const jobA = fakeJob(deliveryIdA);
    const jobB = fakeJob(deliveryIdB);

    // Fire both at once — with RL_MAX_INFLIGHT=1, the atomic token-bucket
    // script guarantees exactly one of these two wins the single token.
    // allSettled (not all) because the loser is expected to throw
    // DelayedError — that's success for this test, not a failure to catch.
    await Promise.allSettled([processDelivery(jobA), processDelivery(jobB)]);

    const countRows = async (deliveryId: string) => {
      const attempts = await pool.query<{ count: string }>(
        `SELECT count(*) FROM delivery_attempts WHERE delivery_id = $1`,
        [deliveryId],
      );
      const transitions = await pool.query<{ count: string }>(
        `SELECT count(*) FROM delivery_transitions WHERE delivery_id = $1`,
        [deliveryId],
      );
      return { attempts: Number(attempts.rows[0]!.count), transitions: Number(transitions.rows[0]!.count) };
    };

    const rowsA = await countRows(deliveryIdA);
    const rowsB = await countRows(deliveryIdB);

    // Exactly one of the two should have proceeded (1 attempt, 3
    // transitions: NULL→PENDING from setup + PENDING→DELIVERING when the
    // processor acquires the token + DELIVERING→DELIVERED on success) and the
    // other should have been rate-limited (0 attempts, still just the
    // original "created" transition — moveToDelayed touches BullMQ, not
    // Postgres). Asserted explicitly before picking winner/loser so a bug
    // here fails with a clear message instead of a confusing downstream
    // mismatch.
    const attemptCounts = [rowsA.attempts, rowsB.attempts].sort();
    expect(attemptCounts).toEqual([0, 1]);

    const winner =
      rowsA.attempts === 1 ? { id: deliveryIdA, job: jobA, rows: rowsA } : { id: deliveryIdB, job: jobB, rows: rowsB };
    const loser = winner.id === deliveryIdA ? { id: deliveryIdB, job: jobB } : { id: deliveryIdA, job: jobA };

    expect(winner.rows.transitions).toBe(3);

    const loserRows = await countRows(loser.id);
    expect(loserRows.attempts).toBe(0);
    expect(loserRows.transitions).toBe(1); // unchanged — just the original "created" row
    expect(loser.job.moveToDelayed).toHaveBeenCalledTimes(1);

    // The winner's HTTP call (2s) has resolved by the time Promise.allSettled
    // returned. Confirm it actually delivered, then simulate BullMQ
    // redelivering the rate-limited job once its delay elapses — the bucket
    // token the winner held has been released by now (processor.ts's
    // finally), so this should go through cleanly.
    const winnerStatus = await pool.query<{ status: string }>(
      `SELECT status FROM deliveries WHERE id = $1`,
      [winner.id],
    );
    expect(winnerStatus.rows[0]!.status).toBe('DELIVERED');

    await processDelivery(fakeJob(loser.id));

    const loserStatus = await pool.query<{ status: string }>(
      `SELECT status FROM deliveries WHERE id = $1`,
      [loser.id],
    );
    expect(loserStatus.rows[0]!.status).toBe('DELIVERED');
  }, 20_000);
});
