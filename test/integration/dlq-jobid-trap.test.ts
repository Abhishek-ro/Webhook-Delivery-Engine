import { describe, it, expect } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { webhookDeliveryQueue } from '../../src/queue/queues.js';
import { buildExhaustedDelivery } from './helpers.js';

// Proves the *reason* the retry API insists on a fresh jobId
// (`${deliveryId}:retry:${epochMs}`, never the original `deliveryId`):
// BullMQ treats `.add()` with a jobId it has already seen as a no-op and
// hands back the existing job, completely silently — no error, no new
// attempt, nothing for a naive "just re-add it" retry to even notice went
// wrong.
describe('DLQ jobId trap', () => {
  it('re-adding with the original jobId is a silent no-op, not a fresh retry', async () => {
    const { deliveryId } = await buildExhaustedDelivery({
      clientId: 'dlq-jobid-trap-test',
      path: '/fail/503',
    });

    // Pause the queue so the live worker can't consume the job between
    // the two adds. We need the job to still exist in Redis when the
    // second add() runs — otherwise BullMQ sees no existing job and
    // creates a fresh one (which is the behaviour we're NOT testing here).
    //
    // NOTE: queue.pause() sets a Redis key; all worker processes (including
    // the Docker workers) honour it and stop consuming until resume(). The
    // pause is short (~200ms) so it does not disturb any in-flight test.
    await webhookDeliveryQueue.pause();

    try {
      await webhookDeliveryQueue.add('deliver', { deliveryId }, { jobId: deliveryId });

      // BullMQ's add() sets job.timestamp = Date.now() in JavaScript BEFORE
      // the Redis call — the returned object's .timestamp is the call-site
      // wall-clock time, not what is stored in Redis. Use getJob() to read
      // the actual timestamp stored in Redis so we have an authoritative
      // reference point.
      const firstJob = await webhookDeliveryQueue.getJob(deliveryId);
      const redisTimestamp = firstJob!.timestamp;

      await new Promise((r) => setTimeout(r, 200));

      // The actual trap: re-adding with the *same* jobId. BullMQ's Lua
      // script short-circuits and returns the existing job without writing
      // anything new. If a new job were created the timestamp in Redis would
      // change; if it's a true no-op it stays at redisTimestamp.
      await webhookDeliveryQueue.add('deliver', { deliveryId }, { jobId: deliveryId });
      const afterSecondAdd = await webhookDeliveryQueue.getJob(deliveryId);
      expect(afterSecondAdd?.timestamp).toBe(redisTimestamp);
    } finally {
      await webhookDeliveryQueue.resume();
      // Remove the waiting job — the worker never saw it while paused.
      await (await webhookDeliveryQueue.getJob(deliveryId))?.remove().catch(() => undefined);
    }

    const attemptsResult = await pool.query<{ count: string }>(
      `SELECT count(*) FROM delivery_attempts WHERE delivery_id = $1`,
      [deliveryId],
    );
    expect(Number(attemptsResult.rows[0]!.count)).toBe(5); // unchanged — no new attempts from either add

    const statusResult = await pool.query<{ status: string }>(
      `SELECT status FROM deliveries WHERE id = $1`,
      [deliveryId],
    );
    expect(statusResult.rows[0]!.status).toBe('DLQ'); // unchanged
  }, 20_000);
});
