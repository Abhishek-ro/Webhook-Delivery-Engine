import { describe, it, expect, beforeAll } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { registerEndpoint, postEvent, waitForStatus, resetReceiver } from './helpers.js';

// Real timers, real wait — this is the one test in the suite that's
// supposed to take ~45s of wall clock. webhookBackoff(attempt) returns a
// value uniformly distributed in [base/2, base): attempt 1 -> [5s,10s),
// attempt 2 -> [15s,30s) (src/queue/backoff.ts, base table 10s/30s/2m/...).
// A few seconds of slack are added on top of the upper bound for BullMQ's
// own scheduling/dispatch overhead, not because the jitter math is fuzzy.
describe('retry — jittered backoff spacing', () => {
  beforeAll(async () => {
    await resetReceiver();
  });

  it('endpoint that fails twice then recovers lands attempts at [5s,10s) then [15s,30s)', async () => {
    const endpoint = await registerEndpoint({ clientId: 'retry-test', path: '/flap/2' });
    const idemKey = `retry-${Date.now()}`;

    const { delivery_id: deliveryId } = await postEvent({
      endpointId: endpoint.id,
      idempotencyKey: idemKey,
    });

    const finalStatus = await waitForStatus(deliveryId, 'DELIVERED', 60_000);
    expect(finalStatus).toBe('DELIVERED');

    const result = await pool.query<{ attempt_number: number; started_at: Date }>(
      `SELECT attempt_number, started_at
       FROM delivery_attempts
       WHERE delivery_id = $1
       ORDER BY attempt_number ASC`,
      [deliveryId],
    );
    expect(result.rows).toHaveLength(3);

    const gap1 = result.rows[1]!.started_at.getTime() - result.rows[0]!.started_at.getTime();
    const gap2 = result.rows[2]!.started_at.getTime() - result.rows[1]!.started_at.getTime();

    expect(gap1).toBeGreaterThanOrEqual(5_000);
    expect(gap1).toBeLessThan(11_000);
    expect(gap2).toBeGreaterThanOrEqual(15_000);
    expect(gap2).toBeLessThan(31_000);
  }, 90_000);
});
