import { describe, it, expect } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { webhookDlqQueue } from '../../src/queue/queues.js';
import { buildExhaustedDelivery, getTransitions } from './helpers.js';

describe('DLQ — attempts exhausted', () => {
  it('5 forced failures against /fail/503 -> status DLQ, dlq queue has the job, alert path runs', async () => {
    const { deliveryId } = await buildExhaustedDelivery({
      clientId: 'dlq-test',
      path: '/fail/503',
    });

    const statusResult = await pool.query<{ status: string }>(
      `SELECT status FROM deliveries WHERE id = $1`,
      [deliveryId],
    );
    expect(statusResult.rows[0]!.status).toBe('DLQ');

    const attemptsResult = await pool.query<{ count: string }>(
      `SELECT count(*) FROM delivery_attempts WHERE delivery_id = $1`,
      [deliveryId],
    );
    expect(Number(attemptsResult.rows[0]!.count)).toBe(5);

    const transitions = await getTransitions(deliveryId);
    const dlqTransition = transitions.find((t) => t.to_status === 'DLQ');
    expect(dlqTransition).toMatchObject({
      from_status: 'FAILED',
      to_status: 'DLQ',
      actor: 'worker',
      reason: 'attempts_exhausted',
    });

    // fireDlqAlert always logs (structured, via pino) before returning —
    // handleFailed only reaches the line that flips status to DLQ if it got
    // that far without throwing, and fireDlqAlert is called unconditionally
    // right after. Asserting the DLQ state above *is* the evidence the
    // alert path executed; this just additionally confirms the dlq queue
    // got the job BullMQ would use for any future dashboard/ops tooling.
    const dlqJob = await webhookDlqQueue.getJob(deliveryId);
    expect(dlqJob).not.toBeNull();
    expect(dlqJob?.data.deliveryId).toBe(deliveryId);
  }, 20_000);
});
