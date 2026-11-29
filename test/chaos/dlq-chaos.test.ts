import { describe, it, expect } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { webhookDlqQueue } from '../../src/queue/queues.js';
import { buildExhaustedDelivery } from '../integration/helpers.js';
import { assertInvariants } from './assertions.js';

describe('chaos: DLQ via exhausted attempts', () => {
  it('builds an exhausted delivery -> DLQ and invariants hold', async () => {
    const { deliveryId } = await buildExhaustedDelivery({
      clientId: 'chaos-dlq',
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
    expect(Number(attemptsResult.rows[0]!.count)).toBeGreaterThanOrEqual(5);

    const dlqJob = await webhookDlqQueue.getJob(deliveryId);
    expect(dlqJob).not.toBeNull();
    expect(dlqJob?.data.deliveryId).toBe(deliveryId);

    await assertInvariants();
  }, 120_000);
});
