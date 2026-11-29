import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { webhookDeliveryQueue } from '../../src/queue/queues.js';
import { claimUnenqueued } from '../../src/db/deliveries.repo.js';
import { config } from '../../src/shared/config.js';

describe('claimUnenqueued — concurrent reconciler ticks', () => {
  let endpointId: string;
  let eventId: string;
  let deliveryId: string;

  beforeAll(async () => {
    const ep = await pool.query<{ id: string }>(
      `INSERT INTO endpoints (client_id, url, signing_secret)
       VALUES ('reconciler-test', 'http://localhost:4000/ok', 'whsec_test')
       RETURNING id`,
    );
    endpointId = ep.rows[0]!.id;

    const ev = await pool.query<{ id: string }>(
      `INSERT INTO events (client_id, idempotency_key, event_type, payload)
       VALUES ('reconciler-test', $1, 'test.event', '{}')
       RETURNING id`,
      [`reconciler-concurrent-${Date.now()}`],
    );
    eventId = ev.rows[0]!.id;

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
    deliveryId = dl.rows[0]!.id;

    await pool.query(
      `INSERT INTO delivery_transitions (delivery_id, from_status, to_status, actor, reason)
       VALUES ($1, NULL, 'PENDING', 'api', 'created')`,
      [deliveryId],
    );
  });

  afterAll(async () => {
    const job = await webhookDeliveryQueue.getJob(deliveryId);
    // The live worker may have already locked the job before afterAll fires.
    await job?.remove().catch(() => undefined);

    // Poll until the delivery reaches a terminal state before deleting rows.
    // Race: claimUnenqueued enqueued the job → the live worker picks it up
    // and writes delivery_attempts rows inside a transaction. If we delete
    // delivery_attempts first and the worker then commits a new row, the
    // subsequent DELETE FROM deliveries fails with an FK violation. Because
    // recordAttempt is atomic (delivery_attempts + deliveries update in one
    // transaction), once we observe a terminal status, no new attempt rows
    // will ever be written for this delivery.
    for (let i = 0; i < 40; i++) {
      const r = await pool.query<{ status: string }>(
        `SELECT status FROM deliveries WHERE id = $1`,
        [deliveryId],
      );
      const s = r.rows[0]?.status;
      if (!s || s === 'DELIVERED' || s === 'FAILED' || s === 'DLQ') break;
      await new Promise<void>((res) => setTimeout(res, 250));
    }

    // Delete child rows first — delivery_attempts → deliveries is a FK.
    await pool.query(`DELETE FROM delivery_attempts WHERE delivery_id = $1`, [deliveryId]);
    await pool.query(`DELETE FROM delivery_transitions WHERE delivery_id = $1`, [deliveryId]);
    await pool.query(`DELETE FROM deliveries WHERE id = $1`, [deliveryId]);
    await pool.query(`DELETE FROM events WHERE id = $1`, [eventId]);
    await pool.query(`DELETE FROM endpoints WHERE id = $1`, [endpointId]);
  });

  it('two concurrent ticks produce exactly one job', async () => {
    await Promise.all([
      claimUnenqueued(config.RECONCILER_BATCH_SIZE),
      claimUnenqueued(config.RECONCILER_BATCH_SIZE),
    ]);

    const job = await webhookDeliveryQueue.getJob(deliveryId);
    expect(job).not.toBeNull();
    expect(job?.data.deliveryId).toBe(deliveryId);

    let enqueued = false;
    for (let i = 0; i < 10; i++) {
      const row = await pool.query<{ enqueued: boolean }>(
        `SELECT enqueued FROM deliveries WHERE id = $1`,
        [deliveryId],
      );
      enqueued = row.rows[0]?.enqueued ?? false;
      if (enqueued) break;
      await new Promise<void>((r) => setTimeout(r, 100));
    }
    expect(enqueued).toBe(true);
  });
});
