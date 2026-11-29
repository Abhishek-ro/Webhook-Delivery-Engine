import { describe, it, expect } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { webhookDeliveryQueue } from '../../src/queue/queues.js';
import {
  registerEndpoint,
  postEvent,
  waitForStatus,
  resetReceiver,
  receiverRequests,
} from '../integration/helpers.js';
import { assertInvariants } from './assertions.js';

// Unlike stall-job.test.ts, nothing here is timing-sensitive — the
// DELIVERED-status guard in processor.ts is a plain status check, so this
// scenario is deterministic regardless of when the live worker happens to
// pick the forced job up.
describe('chaos: forced double-processing of a DELIVERED delivery', () => {
  it('re-adding a job for an already-DELIVERED delivery is acked with zero new HTTP calls', async () => {
    await resetReceiver();
    const endpoint = await registerEndpoint({ clientId: 'chaos-double-processing-test', path: '/ok' });
    const idemKey = `chaos-double-processing-${Date.now()}`;
    const { delivery_id: deliveryId } = await postEvent({
      endpointId: endpoint.id,
      idempotencyKey: idemKey,
    });

    const status = await waitForStatus(deliveryId, 'DELIVERED', 20_000);
    expect(status).toBe('DELIVERED');

    const requestsBefore = await receiverRequests(deliveryId);
    expect(requestsBefore).toHaveLength(1);

    // Force a second processing pass — a fresh jobId, exactly the shape a
    // (hypothetical, buggy) re-retry would take. The DELIVERED-status guard
    // in processor.ts is what's supposed to catch this, not BullMQ jobId
    // dedup (this jobId has never existed before, so BullMQ won't no-op it
    // the way dlq-jobid-trap.test.ts exercises).
    const forcedJob = await webhookDeliveryQueue.add(
      'deliver',
      { deliveryId },
      { jobId: `${deliveryId}:retry:0` },
    );

    // Give the live worker a moment to pick it up and (correctly) no-op it.
    await new Promise((r) => setTimeout(r, 2_000));

    const requestsAfter = await receiverRequests(deliveryId);
    expect(requestsAfter).toHaveLength(1); // zero second HTTP calls

    const attempts = await pool.query<{ count: string }>(
      `SELECT count(*) FROM delivery_attempts WHERE delivery_id = $1`,
      [deliveryId],
    );
    expect(Number(attempts.rows[0]!.count)).toBe(1); // zero new attempt rows either

    const finalStatus = await pool.query<{ status: string }>(
      `SELECT status FROM deliveries WHERE id = $1`,
      [deliveryId],
    );
    expect(finalStatus.rows[0]!.status).toBe('DELIVERED');

    await assertInvariants();

    await forcedJob.remove().catch(() => {});
  }, 30_000);
});
