import { describe, it, expect } from 'vitest';
import { registerEndpoint, postEvent, resetReceiver } from '../integration/helpers.js';
import { flushRedis } from './compose.js';
import { assertInvariants } from './assertions.js';

// Promotes the second half of test/integration/duplicate.test.ts into the
// chaos harness with invariant checks bolted on — same scenario, but here
// it's one entry in the suite `make chaos` runs end to end, not a one-off.
describe('chaos: Redis flush between duplicate POSTs', () => {
  it('identical POST after a full Redis flush still dedupes to one event, one delivery', async () => {
    await resetReceiver();
    const endpoint = await registerEndpoint({ clientId: 'chaos-redis-flush-test', path: '/ok' });
    const idemKey = `chaos-redis-flush-${Date.now()}`;

    const first = await postEvent({ endpointId: endpoint.id, idempotencyKey: idemKey });
    expect(first.duplicate).toBe(false);

    await flushRedis();

    const second = await postEvent({ endpointId: endpoint.id, idempotencyKey: idemKey });
    expect(second.duplicate).toBe(true);
    expect(second.event_id).toBe(first.event_id);
    expect(second.delivery_id).toBe(first.delivery_id);

    await assertInvariants();
  }, 30_000);
});
