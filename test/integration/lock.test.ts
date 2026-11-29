import { describe, it, expect } from 'vitest';
import { redis } from '../../src/redis/client.js';
import { acquire, release, extend, lockKey } from '../../src/redis/lock.js';

// Real Redis, real Lua scripts (release_lock.lua / extend_lock.lua) — this
// is why it lives under test/integration, not test/unit, even though the
// checklist's literal path was test/unit/lock.test.ts: faking SCRIPT
// LOAD/EVALSHA semantics well enough to trust them is harder than just
// running them against a real Redis, and the "lint-typecheck-unit" CI job
// deliberately has no Redis service (see ci.yml) so it stays fast.
describe('distributed lock — token-checked release/extend', () => {
  it('a mismatched token cannot release a lock someone else holds', async () => {
    const deliveryId = `lock-test-${Date.now()}-a`;
    const { acquired, token } = await acquire(deliveryId);
    expect(acquired).toBe(true);

    expect(await release(deliveryId, 'not-the-real-token')).toBe(false);

    // the real lock must still be intact after the failed attempt
    expect(await release(deliveryId, token)).toBe(true);
  });

  it('release returns false once a different holder owns the key (TTL-expired-then-reacquired)', async () => {
    const deliveryId = `lock-test-${Date.now()}-b`;
    const { token: firstToken } = await acquire(deliveryId);

    // Simulates TTL expiry followed by a different worker winning the next
    // acquire — same end state the Lua script is checking for, reached
    // deterministically instead of waiting out a real TTL.
    await redis.del(lockKey(deliveryId));
    const { acquired: secondAcquired, token: secondToken } = await acquire(deliveryId);
    expect(secondAcquired).toBe(true);
    expect(secondToken).not.toBe(firstToken);

    expect(await release(deliveryId, firstToken)).toBe(false);
    expect(await release(deliveryId, secondToken)).toBe(true);
  });

  it('extend returns false once the lock has expired', async () => {
    const deliveryId = `lock-test-${Date.now()}-c`;
    const { token } = await acquire(deliveryId);

    await redis.del(lockKey(deliveryId));

    expect(await extend(deliveryId, token)).toBe(false);
  });

  it('extend succeeds and refreshes the TTL while we still hold the lock', async () => {
    const deliveryId = `lock-test-${Date.now()}-d`;
    const { token } = await acquire(deliveryId);

    expect(await extend(deliveryId, token)).toBe(true);
    const ttl = await redis.pttl(lockKey(deliveryId));
    expect(ttl).toBeGreaterThan(0);

    expect(await release(deliveryId, token)).toBe(true);
  });
});
