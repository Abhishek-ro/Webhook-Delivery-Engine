import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execa } from 'execa';
import { pool } from '../../src/db/pool.js';
import { webhookDeliveryQueue } from '../../src/queue/queues.js';
import { registerEndpoint, postEvent, waitForStatus, receiverRequests, resetReceiver } from './helpers.js';

// Requires `docker compose up` with the worker service at its default
// deploy.replicas: 2 (docker-compose.yml) — this test kills one replica
// mid-delivery and asserts the surviving replica finishes the job. There's
// no in-process way to fake "a worker process died mid-HTTP-call"; this has
// to run against real containers.
describe('worker crash mid-delivery — surviving replica completes it', () => {
  // Lifted to describe scope so afterAll can clean up even if the test body throws.
  let endpointId: string | undefined;
  let deliveryId: string | undefined;

  beforeAll(async () => {
    await resetReceiver();
    // A previous test run may have killed one worker and left it dead (no
    // restart policy in compose). `up -d worker` brings stopped containers
    // back without rebuilding images, then we give them a moment to connect.
    await execa('docker', ['compose', 'up', '-d', 'worker']);
    await new Promise((r) => setTimeout(r, 3_000));
  });

  afterAll(async () => {
    // Restart the worker we killed so subsequent `pnpm test:int` runs
    // still see 2 replicas. Swallow errors — if the compose stack is
    // already gone this is a no-op.
    await execa('docker', ['compose', 'up', '-d', 'worker']).catch(() => undefined);

    // Clean up DB rows so no delivery lingers in DELIVERING, which would
    // trip the I4 audit invariant on the next test run.
    if (deliveryId) {
      // Wait for the delivery to reach a terminal state before deleting.
      // The surviving worker may still be in the middle of its HTTP call —
      // deleting while it's in-flight causes FK violations.
      // docker-compose.yml LOCK_TTL_MS=10s + BULLMQ_LOCK_DURATION_MS=15s means
      // the surviving worker reclaims and completes within ~30s of the kill.
      for (let i = 0; i < 60; i++) {
        const { rows } = await pool.query<{ status: string }>(
          `SELECT status FROM deliveries WHERE id = $1`, [deliveryId],
        );
        if (['DELIVERED', 'FAILED', 'DLQ'].includes(rows[0]?.status ?? '')) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      const evRow = await pool.query<{ event_id: string }>(
        `SELECT event_id FROM deliveries WHERE id = $1`, [deliveryId],
      );
      const eventId = evRow.rows[0]?.event_id;
      await (await webhookDeliveryQueue.getJob(deliveryId))?.remove().catch(() => undefined);
      await pool.query(`DELETE FROM delivery_attempts WHERE delivery_id = $1`, [deliveryId]);
      await pool.query(`DELETE FROM delivery_transitions WHERE delivery_id = $1`, [deliveryId]);
      await pool.query(`DELETE FROM deliveries WHERE id = $1`, [deliveryId]);
      if (eventId) await pool.query(`DELETE FROM events WHERE id = $1`, [eventId]);
    }
    if (endpointId) {
      await pool.query(`DELETE FROM endpoints WHERE id = $1`, [endpointId]);
    }
  });

  it('docker kill on one worker container does not stall the delivery', async () => {
    const endpoint = await registerEndpoint({ clientId: 'worker-kill-test', path: '/timeout/8000' });
    endpointId = endpoint.id;

    const idemKey = `worker-kill-${Date.now()}`;
    const result = await postEvent({
      endpointId: endpoint.id,
      idempotencyKey: idemKey,
    });
    deliveryId = result.delivery_id;

    // Give BullMQ a moment to hand the job to a worker and for that worker
    // to be inside the 8s HTTP call before we pull the rug out.
    await new Promise((r) => setTimeout(r, 2_000));

    const { stdout } = await execa('docker', ['compose', 'ps', '-q', 'worker']);
    const containerIds = stdout
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    if (containerIds.length < 2) {
      throw new Error(
        `expected 2 worker replicas (docker-compose.yml deploy.replicas), found ${containerIds.length} — is the stack up via 'docker compose up'?`,
      );
    }

    await execa('docker', ['kill', containerIds[0]!]);

    // docker-compose.yml sets BULLMQ_LOCK_DURATION_MS=15s, LOCK_TTL_MS=10s,
    // and BULLMQ_STALLED_INTERVAL_MS=5s. The surviving worker reclaims the
    // stalled job within ~20s (7.5s BullMQ lock half-life + 5s stalled check
    // + buffer), then delivers via /timeout/8000 in 8s → DELIVERED by ~30s.
    const finalStatus = await waitForStatus(deliveryId, 'DELIVERED', 45_000);
    expect(finalStatus).toBe('DELIVERED');

    const requests = await receiverRequests(deliveryId);
    expect(requests.length).toBeGreaterThanOrEqual(1);
  }, 90_000);
});
