import { describe, it, expect } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { buildExhaustedDelivery, getTransitions, waitForStatus, RECEIVER_INTERNAL_URL } from './helpers.js';

const API_BASE_URL = process.env['API_BASE_URL'] ?? 'http://localhost:3000';

// Requires the full stack up: the retry API enqueues a *real* job with a
// fresh jobId, and the real worker container is what actually delivers it.
describe('DLQ manual retry', () => {
  it('flip the endpoint to /ok, retry via the API -> DELIVERED, transition chain shows manual-retry, attempt numbering continues', async () => {
    const { deliveryId, endpointId } = await buildExhaustedDelivery({
      clientId: 'dlq-retry-test',
      path: '/fail/503',
    });

    // The endpoint was dead when this delivery exhausted its attempts —
    // "fix" it before retrying, same as an operator would.
    const patchRes = await fetch(`${API_BASE_URL}/v1/endpoints/${endpointId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${RECEIVER_INTERNAL_URL}/ok` }),
    });
    expect(patchRes.ok).toBe(true);

    const retryRes = await fetch(`${API_BASE_URL}/v1/dlq/${deliveryId}/retry`, { method: 'POST' });
    expect(retryRes.status).toBe(202);
    const retryBody = (await retryRes.json()) as { retry_job_id: string; status: string };
    expect(retryBody.status).toBe('PENDING');
    expect(retryBody.retry_job_id).not.toBe(deliveryId); // must be a fresh jobId, never the original

    const finalStatus = await waitForStatus(deliveryId, 'DELIVERED', 20_000);
    expect(finalStatus).toBe('DELIVERED');

    const transitions = await getTransitions(deliveryId);
    expect(transitions).toContainEqual(
      expect.objectContaining({ from_status: 'DLQ', to_status: 'PENDING', actor: 'manual-retry' }),
    );

    // Audit trail continues — 5 from the original exhaustion + 1 from the
    // successful retry, numbered 6, not reset back to 1.
    const attemptsResult = await pool.query<{ attempt_number: number; outcome: string }>(
      `SELECT attempt_number, outcome
       FROM delivery_attempts
       WHERE delivery_id = $1
       ORDER BY attempt_number ASC`,
      [deliveryId],
    );
    expect(attemptsResult.rows).toHaveLength(6);
    expect(attemptsResult.rows[5]).toMatchObject({ attempt_number: 6, outcome: 'SUCCESS' });
  }, 30_000);
});
