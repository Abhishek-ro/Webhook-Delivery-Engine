import { describe, it, expect, afterAll } from 'vitest';

// Must be set before anything that (transitively) imports shared/config.ts
// loads. Only affects this test process — building our own in-process
// Fastify app below is what makes that meaningful (a separately-running API
// container would never see this override; see helpers.ts's comment on why
// several other tests in this suite have the same constraint).
process.env['BACKPRESSURE_QUEUE_LIMIT'] = '10';

describe('backpressure', () => {
  afterAll(() => {
    delete process.env['BACKPRESSURE_QUEUE_LIMIT'];
  });

  it('wait+delayed past the threshold sheds new ingestion with 429; draining resumes 202', async () => {
    const { buildApp } = await import('../../src/api/app.js');
    const { webhookDeliveryQueue } = await import('../../src/queue/queues.js');
    const { pool } = await import('../../src/db/pool.js');

    const app = buildApp();
    await app.ready();

    const ep = await pool.query<{ id: string }>(
      `INSERT INTO endpoints (client_id, url, signing_secret)
       VALUES ('backpressure-test', 'http://localhost:4000/ok', 'whsec_test_receiver_secret')
       RETURNING id`,
    );
    const endpointId = ep.rows[0]!.id;

    // Parked far enough in the future (10 min) that no live worker will
    // ever pick them up during this test — they exist purely to push
    // wait+delayed past the threshold. Deliberately decoupled from any real
    // delivery row: isOverloaded() only ever looks at the queue, never
    // Postgres, so there's no need for these to correspond to anything real.
    const dummyJobs = await Promise.all(
      Array.from({ length: 11 }, (_, i) =>
        webhookDeliveryQueue.add(
          'deliver',
          { deliveryId: `backpressure-dummy-${i}` },
          { delay: 600_000, jobId: `backpressure-dummy-${i}` },
        ),
      ),
    );

    try {
      // Let any pre-existing cached (under-threshold) count from
      // QUEUE_DEPTH_CACHE_MS (1s default) expire before flooding, so every
      // request below sees the fresh, overloaded count.
      await new Promise((r) => setTimeout(r, 1_100));

      const floodResults = await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          app.inject({
            method: 'POST',
            url: '/v1/events',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `backpressure-flood-${i}` },
            body: JSON.stringify({ endpoint_id: endpointId, event_type: 'test.event', payload: {} }),
          }),
        ),
      );

      const rejected = floodResults.filter((r) => r.statusCode === 429);
      expect(rejected.length).toBeGreaterThan(0);
      for (const r of rejected) {
        expect(r.headers['retry-after']).toBe('5');
        expect(r.json()).toMatchObject({ error: { code: 'BACKPRESSURE' } });
      }
    } finally {
      await Promise.all(dummyJobs.map((job) => job.remove()));
      // Drain any waiting flood jobs that slipped through as 202. On Docker
      // Desktop (Windows) workers may not process them within the 1.1 s cache
      // window, keeping the queue above threshold for the after-drain check.
      await webhookDeliveryQueue.drain();
    }

    await new Promise((r) => setTimeout(r, 1_100)); // let the memoized count expire again, post-drain

    const afterDrain = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': `backpressure-after-drain-${Date.now()}`,
      },
      body: JSON.stringify({ endpoint_id: endpointId, event_type: 'test.event', payload: {} }),
    });
    expect(afterDrain.statusCode).toBe(202);

    await app.close();
  }, 30_000);
});
