import { describe, it, expect, vi } from 'vitest';
import RedisMock from 'ioredis-mock';

// Pure state-walk against ioredis-mock — no live Redis, no real TTL waits.
// "Open key expired" is simulated by deleting it directly rather than
// waiting out CB_OPEN_SECONDS (60s default); ioredis-mock supports the
// plain commands the breaker uses (INCR/EXPIRE/EXISTS/GET/SET NX-EX/DEL)
// well — there's no Lua script here to worry about faking.
const mockRedis = new RedisMock();

vi.mock('../../src/redis/client.js', () => ({
  redis: mockRedis,
}));

const { checkState, recordFailure, onProbeResult } = await import(
  '../../src/redis/circuitBreaker.js'
);
const { config } = await import('../../src/shared/config.js');

function openKey(endpointId: string): string {
  return `wh:cb:${endpointId}:open`;
}

describe('circuit breaker state walk', () => {
  it('closed -> open -> probe -> closed', async () => {
    const endpointId = 'ep-walk-a';

    expect(await checkState(endpointId)).toBe('closed');

    for (let i = 0; i < config.CB_FAIL_THRESHOLD; i++) {
      await recordFailure(endpointId);
    }
    expect(await checkState(endpointId)).toBe('open');

    // Simulate the open flag's TTL expiring (half-open).
    await mockRedis.del(openKey(endpointId));

    expect(await checkState(endpointId)).toBe('probe'); // first worker in wins the probe
    expect(await checkState(endpointId)).toBe('open'); // second worker loses it, still fails fast

    await onProbeResult(endpointId, true);

    expect(await checkState(endpointId)).toBe('closed'); // fully reset
  });

  it('closed -> open -> probe -> open (probe failure re-opens immediately, no 20-failure wait)', async () => {
    const endpointId = 'ep-walk-b';

    for (let i = 0; i < config.CB_FAIL_THRESHOLD; i++) {
      await recordFailure(endpointId);
    }
    expect(await checkState(endpointId)).toBe('open');

    await mockRedis.del(openKey(endpointId));
    expect(await checkState(endpointId)).toBe('probe');

    await onProbeResult(endpointId, false);

    expect(await checkState(endpointId)).toBe('open');
  });
});
