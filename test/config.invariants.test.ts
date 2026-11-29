import { describe, it, expect, beforeAll } from 'vitest';

beforeAll(() => {
  process.env['DATABASE_URL'] = 'postgres://test:test@localhost:5432/test';
  process.env['REDIS_URL'] = 'redis://localhost:6379';
});

const getConfig = async () => {
  const { config } = await import('../src/shared/config.js');
  return config;
};

describe('SCHEMA.md §4 — ordering invariants', () => {
  it('HTTP_TIMEOUT_MS < LOCK_TTL_MS', async () => {
    const c = await getConfig();
    expect(c.HTTP_TIMEOUT_MS).toBeLessThan(c.LOCK_TTL_MS);
  });

  it('LOCK_HEARTBEAT_INTERVAL_MS < LOCK_TTL_MS / 2', async () => {
    const c = await getConfig();
    expect(c.LOCK_HEARTBEAT_INTERVAL_MS).toBeLessThan(c.LOCK_TTL_MS / 2);
  });

  it('BULLMQ_LOCK_DURATION_MS > HTTP_TIMEOUT_MS', async () => {
    const c = await getConfig();
    expect(c.BULLMQ_LOCK_DURATION_MS).toBeGreaterThan(c.HTTP_TIMEOUT_MS);
  });

  it('RECONCILER_GRACE_SECONDS * 1000 >> typical enqueue latency (must be > 1000ms)', async () => {
    const c = await getConfig();
    expect(c.RECONCILER_GRACE_SECONDS * 1000).toBeGreaterThan(1_000);
  });

  it('REMOVE_ON_COMPLETE_AGE_S >= dashboard recent window (must be >= 3600)', async () => {
    const c = await getConfig();
    expect(c.REMOVE_ON_COMPLETE_AGE_S).toBeGreaterThanOrEqual(3_600);
  });

  it('BACKOFF_BASE_MS has exactly 5 entries (one per attempt)', async () => {
    const c = await getConfig();
    expect(c.BACKOFF_BASE_MS).toHaveLength(5);
  });

  it('BACKOFF_BASE_MS entries are strictly increasing', async () => {
    const c = await getConfig();
    for (let i = 1; i < c.BACKOFF_BASE_MS.length; i++) {
      expect(c.BACKOFF_BASE_MS[i]).toBeGreaterThan(c.BACKOFF_BASE_MS[i - 1]!);
    }
  });
});
