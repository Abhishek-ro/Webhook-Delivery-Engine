import { describe, it, expect, beforeAll } from 'vitest';
import {
  registerEndpoint,
  postEvent,
  waitForStatus,
  receiverRequests,
  resetReceiver,
  getTransitions,
} from './helpers.js';

// Requires the full stack up (`docker compose up` / `make up`) — API,
// worker, reconciler, and test-receiver all reachable on their published
// ports. This is the Week 1 exit criterion: "curl POST /v1/events -> webhook
// arrives at test receiver with valid HMAC, status DELIVERED, transition
// chain PENDING->DELIVERING->DELIVERED in SQL."
describe('happy path — first attempt delivers', () => {
  beforeAll(async () => {
    await resetReceiver();
  });

  it('event is delivered on attempt 1 with a valid signature and a clean transition chain', async () => {
    const endpoint = await registerEndpoint({ clientId: 'happy-test', path: '/ok' });
    const idemKey = `happy-${Date.now()}`;

    const { delivery_id: deliveryId } = await postEvent({
      endpointId: endpoint.id,
      idempotencyKey: idemKey,
    });

    const finalStatus = await waitForStatus(deliveryId, 'DELIVERED', 20_000);
    expect(finalStatus).toBe('DELIVERED');

    const requests = await receiverRequests(deliveryId);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.validSignature).toBe(true);
    expect(requests[0]!.attempt).toBe(1);

    const transitions = await getTransitions(deliveryId);
    expect(transitions.map((t) => t.to_status)).toEqual(['PENDING', 'DELIVERING', 'DELIVERED']);
  }, 20_000);
});
