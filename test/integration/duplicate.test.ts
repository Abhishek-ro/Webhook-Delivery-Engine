import { describe, it, expect, beforeAll } from 'vitest';
import { redis } from '../../src/redis/client.js';
import { registerEndpoint, postEvent, resetReceiver } from './helpers.js';

// Week 1 exit criterion: "Same Idempotency-Key POSTed twice -> one events
// row, one delivery, same event_id in both responses. Also true with Redis
// flushed between the two POSTs." Two scenarios, same assertions — only the
// dedupe layer that catches the second POST differs (Redis SETNX vs the
// `uq_events_client_idem` DB constraint).
describe('duplicate Idempotency-Key — one event, one delivery', () => {
  let endpointId: string;

  beforeAll(async () => {
    await resetReceiver();
    const endpoint = await registerEndpoint({ clientId: 'duplicate-test', path: '/ok' });
    endpointId = endpoint.id;
  });

  it('second POST with the same key returns duplicate:true with matching ids (Redis fast path)', async () => {
    const idemKey = `dup-redis-${Date.now()}`;

    const first = await postEvent({ endpointId, idempotencyKey: idemKey });
    const second = await postEvent({ endpointId, idempotencyKey: idemKey });

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.event_id).toBe(first.event_id);
    expect(second.delivery_id).toBe(first.delivery_id);
  });

  it('still dedupes when Redis is flushed between the two POSTs (DB constraint path)', async () => {
    const idemKey = `dup-dbfallback-${Date.now()}`;

    const first = await postEvent({ endpointId, idempotencyKey: idemKey });

    // Wipes the wh:idem:* fast-path key along with everything else in
    // Redis. Safe here because integration test files run serially
    // (vitest.integration.config.ts: fileParallelism: false) and nothing
    // else in this file is mid-flight when it runs.
    await redis.flushdb();

    const second = await postEvent({ endpointId, idempotencyKey: idemKey });

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.event_id).toBe(first.event_id);
    expect(second.delivery_id).toBe(first.delivery_id);
  }, 30_000);
});
