import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IngestResult } from '../../src/db/ingest.js';

const mockPoolQuery = vi.fn();
const mockIngestEvent = vi.fn();
const mockRedisPing = vi.fn().mockResolvedValue('PONG');
const mockIsOverloaded = vi.fn();
const mockEnqueueDelivery = vi.fn();

vi.mock('../../src/db/pool.js', () => ({
  pool: { query: mockPoolQuery, connect: vi.fn() },
}));

vi.mock('../../src/redis/client.js', () => ({
  redis: { get: vi.fn(), set: vi.fn(), ping: mockRedisPing },
}));

vi.mock('../../src/db/ingest.js', () => ({
  ingestEvent: mockIngestEvent,
}));

// Pre-existing gap, found by actually running this suite for the first
// time: enqueueDelivery() calls the real webhookDeliveryQueue (real BullMQ,
// real Redis). events.ts's try/catch around it means a connection failure
// doesn't surface as a thrown error, but ioredis's maxRetriesPerRequest:
// null setting means the underlying command never rejects either — it just
// queues forever waiting for a connection that's never coming in this
// process, hanging the request past the test's timeout. Mocked here so
// this test never touches real infra at all.
vi.mock('../../src/queue/enqueue.js', () => ({
  enqueueDelivery: mockEnqueueDelivery,
}));

// Week 2 Day 5: the backpressure pre-handler runs before anything else in
// this route. Mocked here so this stays a true unit test — isOverloaded()
// otherwise calls the real webhookDeliveryQueue (real BullMQ, real Redis),
// which would hang or throw with no Redis available in this test process.
vi.mock('../../src/api/backpressure.js', () => ({
  isOverloaded: mockIsOverloaded,
}));

const { buildApp } = await import('../../src/api/app.js');

const ACTIVE_ENDPOINT = { id: 'ep-uuid-1', client_id: 'acme', is_active: true };
const INACTIVE_ENDPOINT = { id: 'ep-uuid-2', client_id: 'acme', is_active: false };

const BASE_BODY = {
  endpoint_id: '00000000-0000-0000-0000-000000000001',
  event_type: 'payment.completed',
  payload: { amount: 100 },
};

const FRESH_RESULT: IngestResult = {
  event_id: 'evt-001',
  delivery_id: 'del-001',
  delivery_status: 'PENDING',
  is_new: true,
};

const DUP_RESULT: IngestResult = {
  event_id: 'evt-001',
  delivery_id: 'del-001',
  delivery_status: 'DELIVERED',
  is_new: false,
};

describe('POST /v1/events', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockIsOverloaded.mockResolvedValue(false);
    mockEnqueueDelivery.mockResolvedValue(undefined);
    app = buildApp();
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns 429 with Retry-After when overloaded, before any DB/Redis work', async () => {
    mockIsOverloaded.mockResolvedValue(true);

    const res = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { 'Content-Type': 'application/json' }, // no Idempotency-Key — would 400 if backpressure didn't run first
      body: JSON.stringify(BASE_BODY),
    });

    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.json()).toMatchObject({ error: { code: 'BACKPRESSURE' } });
    expect(mockPoolQuery).not.toHaveBeenCalled();
    expect(mockIngestEvent).not.toHaveBeenCalled();
  });

  it('returns 400 when Idempotency-Key header is missing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(BASE_BODY),
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: { code: 'IDEMPOTENCY_KEY_MISSING' },
    });
  });

  it('returns 400 when Idempotency-Key exceeds 255 chars', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'a'.repeat(256),
      },
      body: JSON.stringify(BASE_BODY),
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: { code: 'IDEMPOTENCY_KEY_TOO_LONG' },
    });
  });

  it('returns 413 when body exceeds 256 KB', async () => {
    const bigBody = JSON.stringify({
      ...BASE_BODY,
      payload: { data: 'x'.repeat(260 * 1024) },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-001' },
      body: bigBody,
    });

    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({
      error: { code: 'PAYLOAD_TOO_LARGE' },
    });
  });

  it('returns 404 when endpoint does not exist', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-001' },
      body: JSON.stringify(BASE_BODY),
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: 'ENDPOINT_NOT_FOUND' } });
  });

  it('returns 409 when endpoint is inactive', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [INACTIVE_ENDPOINT], rowCount: 1 });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-001' },
      body: JSON.stringify(BASE_BODY),
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'ENDPOINT_INACTIVE' } });
  });

  it('returns 202 with duplicate:false for a new event', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [ACTIVE_ENDPOINT], rowCount: 1 });
    mockIngestEvent.mockResolvedValueOnce(FRESH_RESULT);

    const res = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-001' },
      body: JSON.stringify(BASE_BODY),
    });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({
      event_id: 'evt-001',
      delivery_id: 'del-001',
      status: 'PENDING',
      duplicate: false,
    });
    expect(mockEnqueueDelivery).toHaveBeenCalledWith('del-001');
  });

  it('does not enqueue when the event is a duplicate (already enqueued the first time)', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [ACTIVE_ENDPOINT], rowCount: 1 });
    mockIngestEvent.mockResolvedValueOnce(DUP_RESULT);

    await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-001' },
      body: JSON.stringify(BASE_BODY),
    });

    expect(mockEnqueueDelivery).not.toHaveBeenCalled();
  });

  it('returns 200 with duplicate:true for a duplicate Idempotency-Key', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [ACTIVE_ENDPOINT], rowCount: 1 });
    mockIngestEvent.mockResolvedValueOnce(DUP_RESULT);

    const res = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-001' },
      body: JSON.stringify(BASE_BODY),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      event_id: 'evt-001',
      delivery_id: 'del-001',
      duplicate: true,
    });
  });

  it('returns 503 when the endpoint lookup throws a DB error', async () => {
    mockPoolQuery.mockRejectedValueOnce(new Error('connection refused'));

    const res = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-001' },
      body: JSON.stringify(BASE_BODY),
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: 'STORAGE_UNAVAILABLE' } });
  });
});
