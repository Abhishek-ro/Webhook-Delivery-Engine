import { describe, it, expect } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { webhookDeliveryQueue } from '../../src/queue/queues.js';
import { claimUnenqueued } from '../../src/db/deliveries.repo.js';
import { config } from '../../src/shared/config.js';

describe('crash recovery — orphaned delivery', () => {
  it('reconciler enqueues a delivery left with enqueued=false after a crash', async () => {
    const ep = await pool.query<{ id: string }>(
      `INSERT INTO endpoints (client_id, url, signing_secret)
       VALUES ('crash-test', 'http://localhost:4000/ok', 'whsec_test')
       RETURNING id`,
    );
    const endpointId = ep.rows[0]!.id;

    const ev = await pool.query<{ id: string }>(
      `INSERT INTO events (client_id, idempotency_key, event_type, payload)
       VALUES ('crash-test', $1, 'test.event', '{}')
       RETURNING id`,
      [`crash-recovery-${Date.now()}`],
    );
    const eventId = ev.rows[0]!.id;

    // Backdate BOTH created_at and updated_at so claimUnenqueued's
    // updated_at < now() - RECONCILER_GRACE_SECONDS filter sees this row.
    const dl = await pool.query<{ id: string }>(
      `INSERT INTO deliveries (event_id, endpoint_id, status, enqueued, created_at, updated_at)
       VALUES ($1, $2, 'PENDING', false,
               now() - make_interval(secs => $3),
               now() - make_interval(secs => $3))
       RETURNING id`,
      [eventId, endpointId, config.RECONCILER_GRACE_SECONDS + 10],
    );
    const deliveryId = dl.rows[0]!.id;

    await pool.query(
      `INSERT INTO delivery_transitions (delivery_id, from_status, to_status, actor, reason)
       VALUES ($1, NULL, 'PENDING', 'api', 'created')`,
      [deliveryId],
    );

    await claimUnenqueued(config.RECONCILER_BATCH_SIZE);

    const job = await webhookDeliveryQueue.getJob(deliveryId);
    expect(job).not.toBeNull();
    expect(job?.data.deliveryId).toBe(deliveryId);

    const row = await pool.query<{ enqueued: boolean }>(
      `SELECT enqueued FROM deliveries WHERE id = $1`,
      [deliveryId],
    );
    expect(row.rows[0]?.enqueued).toBe(true);

    // Wait for the worker to reach a terminal state before deleting rows.
    // The worker enqueues the job as soon as claimUnenqueued() runs and
    // starts delivering to localhost:4000/ok (fast). If we delete
    // delivery_transitions before the worker's commit lands, it will insert
    // a new row AFTER our DELETE but BEFORE our DELETE deliveries — FK
    // violation. Polling for DELIVERED ensures all writes are done.
    for (let i = 0; i < 30; i++) {
      const { rows } = await pool.query<{ status: string }>(
        `SELECT status FROM deliveries WHERE id = $1`, [deliveryId],
      );
      if (['DELIVERED', 'FAILED', 'DLQ'].includes(rows[0]?.status ?? '')) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    // Job may already be gone (processed and auto-removed).
    await (await webhookDeliveryQueue.getJob(deliveryId))?.remove().catch(() => undefined);
    // Delete child rows first — FK order: attempts → transitions → deliveries.
    await pool.query(`DELETE FROM delivery_attempts WHERE delivery_id = $1`, [deliveryId]);
    await pool.query(`DELETE FROM delivery_transitions WHERE delivery_id = $1`, [deliveryId]);
    await pool.query(`DELETE FROM deliveries WHERE id = $1`, [deliveryId]);
    await pool.query(`DELETE FROM events WHERE id = $1`, [eventId]);
    await pool.query(`DELETE FROM endpoints WHERE id = $1`, [endpointId]);
  }, 90_000);
});
