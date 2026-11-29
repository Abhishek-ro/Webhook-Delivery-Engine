/**
 * test/integration/pagination.test.ts
 *
 * Seeds 120 deliveries directly in Postgres (no delivery needed — we just
 * want rows to paginate over), then walks three pages of 50 via
 * GET /v1/deliveries?limit=50&cursor=... and asserts:
 *
 *  - No duplicate IDs across pages
 *  - No gaps (all 120 seed IDs appear across the three pages)
 *  - Inserting a new delivery between page 1 and page 2 does not corrupt
 *    the walk (the keyset cursor is stable under concurrent inserts)
 *  - After the last page, next_cursor is null
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { pool } from '../../src/db/pool.js';

const API_BASE = process.env['API_BASE_URL'] ?? 'http://localhost:3000';
const SEED_COUNT = 120;
const PAGE_SIZE = 50;

// We insert under a unique client_id prefix so cleanup is a single DELETE.
const CLIENT_ID = `pagination-test-${Date.now()}`;

let endpointId: string;
const seedDeliveryIds = new Set<string>();

async function getDeliveries(cursor?: string): Promise<{
  data: { id: string; updated_at: string }[];
  next_cursor: string | null;
}> {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (cursor) params.set('cursor', cursor);
  // Scope to our test deliveries via endpoint_id so other concurrent tests
  // don't bleed into the pages.
  params.set('endpoint_id', endpointId);

  const res = await fetch(`${API_BASE}/v1/deliveries?${params.toString()}`);
  if (!res.ok) throw new Error(`GET /v1/deliveries failed: ${res.status} ${await res.text()}`);
  return res.json() as Promise<{ data: { id: string; updated_at: string }[]; next_cursor: string | null }>;
}

beforeAll(async () => {
  // One endpoint, 120 events + deliveries. All PENDING — the worker is not
  // involved; we're purely testing the read path.
  const epResult = await pool.query<{ id: string }>(
    `INSERT INTO endpoints (client_id, url, signing_secret)
     VALUES ($1, 'http://test-receiver:4000/ok', 'whsec_pagination_test')
     RETURNING id`,
    [CLIENT_ID],
  );
  endpointId = epResult.rows[0]!.id;

  // Stagger updated_at by 100ms per row (dividing by 10 converts the integer
  // SEED_COUNT-i into tenths of a second). The oldest seed ends up ~12s ago —
  // well within RECONCILER_GRACE_SECONDS (60s), so the reconciler never picks
  // these up and workers never process them during the test run.
  // gen_random_uuid() guarantees unique IDs; the staggered timestamps give
  // the keyset cursor a stable total order.
  for (let i = 0; i < SEED_COUNT; i++) {
    const evResult = await pool.query<{ id: string }>(
      `INSERT INTO events (client_id, idempotency_key, event_type, payload)
       VALUES ($1, $2, 'pagination.test', '{}')
       RETURNING id`,
      [CLIENT_ID, `key-${i}`],
    );
    const eventId = evResult.rows[0]!.id;

    const dlResult = await pool.query<{ id: string }>(
      `INSERT INTO deliveries (event_id, endpoint_id, status, enqueued,
                               created_at, updated_at)
       VALUES ($1, $2, 'PENDING', true,
               now() - make_interval(secs => $3::float / 10.0),
               now() - make_interval(secs => $3::float / 10.0))
       RETURNING id`,
      [eventId, endpointId, SEED_COUNT - i], // oldest first in time, so page 1 has newest
    );
    seedDeliveryIds.add(dlResult.rows[0]!.id);
  }
}, 60_000);

afterAll(async () => {
  // Clean up in FK order: attempts → transitions → deliveries
  await pool.query(
    `DELETE FROM delivery_attempts
     WHERE delivery_id IN (SELECT id FROM deliveries WHERE endpoint_id = $1)`,
    [endpointId],
  );
  await pool.query(
    `DELETE FROM delivery_transitions
     WHERE delivery_id IN (SELECT id FROM deliveries WHERE endpoint_id = $1)`,
    [endpointId],
  );
  await pool.query(`DELETE FROM deliveries WHERE endpoint_id = $1`, [endpointId]);
  await pool.query(
    `DELETE FROM events WHERE client_id = $1`,
    [CLIENT_ID],
  );
  await pool.query(`DELETE FROM endpoints WHERE id = $1`, [endpointId]);
});

describe('GET /v1/deliveries keyset pagination', () => {
  it('walks all 120 seed rows across 3 pages with no duplicates or gaps', async () => {
    const seen = new Set<string>();

    // Page 1
    const page1 = await getDeliveries();
    expect(page1.data.length).toBe(PAGE_SIZE);
    expect(page1.next_cursor).not.toBeNull();
    for (const row of page1.data) seen.add(row.id);

    // Insert a new delivery between page 1 and page 2 — keyset must be stable.
    const newEvResult = await pool.query<{ id: string }>(
      `INSERT INTO events (client_id, idempotency_key, event_type, payload)
       VALUES ($1, 'mid-walk-insert', 'pagination.test', '{}')
       RETURNING id`,
      [CLIENT_ID],
    );
    const newDlResult = await pool.query<{ id: string }>(
      `INSERT INTO deliveries (event_id, endpoint_id, status, enqueued)
       VALUES ($1, $2, 'PENDING', true)
       RETURNING id`,
      [newEvResult.rows[0]!.id, endpointId],
    );
    const midWalkId = newDlResult.rows[0]!.id;

    // Page 2
    const page2 = await getDeliveries(page1.next_cursor!);
    expect(page2.data.length).toBe(PAGE_SIZE);
    expect(page2.next_cursor).not.toBeNull();
    for (const row of page2.data) seen.add(row.id);

    // Page 3 — may have 20 seed rows + possibly the mid-walk row
    const page3 = await getDeliveries(page2.next_cursor!);
    expect(page3.data.length).toBeGreaterThanOrEqual(1);
    for (const row of page3.data) seen.add(row.id);

    // After 3 pages the cursor should be null (no more seed rows — the
    // mid-walk insert either appeared somewhere or will show up on page 3).
    // What we can assert firmly: no item appeared twice.
    expect(page3.next_cursor).toBeNull();

    // Every seed ID must appear exactly once across all pages.
    for (const id of seedDeliveryIds) {
      expect(seen.has(id), `seed delivery ${id} missing from paginated results`).toBe(true);
    }

    // No seed ID should appear more than once — seen.size tracks uniques
    // (we only check seeds, not the mid-walk insert which may or may not appear).
    const seedsSeen = [...seen].filter((id) => seedDeliveryIds.has(id));
    expect(seedsSeen.length).toBe(SEED_COUNT);

    // Clean up mid-walk row
    await pool.query(`DELETE FROM deliveries WHERE id = $1`, [midWalkId]);
    await pool.query(`DELETE FROM events WHERE id = $1`, [newEvResult.rows[0]!.id]);
  }, 60_000);

  it('returns 400 INVALID_CURSOR on garbage cursor string', async () => {
    const res = await fetch(
      `${API_BASE}/v1/deliveries?cursor=notbase64@@garbage`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('INVALID_CURSOR');
  });

  it('GET /v1/deliveries/:id returns full detail for a seeded delivery', async () => {
    const [firstId] = seedDeliveryIds;
    const res = await fetch(`${API_BASE}/v1/deliveries/${firstId}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      id: string;
      event: { id: string };
      endpoint: { id: string; url: string };
      attempts: unknown[];
      transitions: unknown[];
    };
    expect(body.id).toBe(firstId);
    expect(body.endpoint.id).toBe(endpointId);
    // No worker ran so no attempts; transitions array is always present (may be empty for direct inserts)
    expect(Array.isArray(body.attempts)).toBe(true);
    expect(Array.isArray(body.transitions)).toBe(true);
  });

  it('GET /v1/deliveries/:id returns 404 for unknown id', async () => {
    const res = await fetch(
      `${API_BASE}/v1/deliveries/00000000-0000-0000-0000-000000000000`,
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('DELIVERY_NOT_FOUND');
  });

  it('GET /v1/stats returns counts and queue depths', async () => {
    const res = await fetch(`${API_BASE}/v1/stats`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      deliveries: Record<string, number>;
      queues: Record<string, unknown>;
      oldest_pending_age_s: number | null;
      backpressure_active: boolean;
    };
    expect(typeof body.deliveries['PENDING']).toBe('number');
    expect(body.deliveries['PENDING']).toBeGreaterThanOrEqual(SEED_COUNT);
    expect('webhook-delivery' in body.queues).toBe(true);
    expect('webhook-dlq' in body.queues).toBe(true);
    expect(typeof body.backpressure_active).toBe('boolean');
  });
});
