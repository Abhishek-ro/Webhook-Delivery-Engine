import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { DeliveryForWorker } from '../../src/db/deliveries.repo.js';

const getForDeliveryMock = vi.fn();
const transitionMock = vi.fn();
const deliverMock = vi.fn();
const recordAttemptMock = vi.fn();
const acquireMock = vi.fn();
const releaseMock = vi.fn();
const extendMock = vi.fn();
const checkStateMock = vi.fn();
const recordFailureMock = vi.fn();
const onProbeResultMock = vi.fn();
const tryAcquireBucketMock = vi.fn();
const releaseBucketMock = vi.fn();

vi.mock('../../src/db/deliveries.repo.js', () => ({
  getForDelivery: getForDeliveryMock,
  transition: transitionMock,
}));

vi.mock('../../src/worker/httpClient.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/worker/httpClient.js')>(
    '../../src/worker/httpClient.js',
  );
  return {
    ...actual,
    deliver: deliverMock,
  };
});

vi.mock('../../src/db/attempts.repo.js', () => ({
  recordAttempt: recordAttemptMock,
}));

// processor.ts now acquires a Redis lock before doing anything else
// (Week 2 Day 1) — mocked here so this stays a true unit test with no live
// Redis. withLockHeartbeat is the real implementation; it only ever calls
// the (mocked) `extend`, so it's safe to exercise for real.
vi.mock('../../src/redis/lock.js', () => ({
  acquire: acquireMock,
  release: releaseMock,
  extend: extendMock,
}));

// Week 2 Day 3: circuit breaker + per-endpoint rate limiter, also mocked so
// this stays Redis-free.
vi.mock('../../src/redis/circuitBreaker.js', () => ({
  checkState: checkStateMock,
  recordFailure: recordFailureMock,
  onProbeResult: onProbeResultMock,
}));

vi.mock('../../src/redis/tokenBucket.js', () => ({
  tryAcquire: tryAcquireBucketMock,
  release: releaseBucketMock,
}));

const { processDelivery } = await import('../../src/worker/processor.js');

function makeDelivery(status: string, attemptCount = 0): DeliveryForWorker {
  return {
    id: 'd1',
    status,
    attemptCount,
    endpointId: 'ep1',
    endpointUrl: 'https://example.com/hook',
    signingSecret: 'whsec_test',
    endpointActive: true,
    eventId: 'e1',
    eventType: 'test.event',
    payload: { ok: true },
    receivedAt: new Date('2026-06-21T00:00:00Z'),
  };
}

function makeJob(): Job<{ deliveryId: string }> {
  return {
    id: 'd1',
    data: { deliveryId: 'd1' },
    attemptsMade: 0,
    moveToDelayed: vi.fn().mockResolvedValue(undefined),
  } as unknown as Job<{ deliveryId: string }>;
}

describe('processDelivery guard', () => {
  beforeEach(() => {
    getForDeliveryMock.mockReset();
    transitionMock.mockReset();
    deliverMock.mockReset();
    recordAttemptMock.mockReset();
    acquireMock.mockReset();
    releaseMock.mockReset();
    extendMock.mockReset();
    checkStateMock.mockReset();
    recordFailureMock.mockReset();
    onProbeResultMock.mockReset();
    tryAcquireBucketMock.mockReset();
    releaseBucketMock.mockReset();

    acquireMock.mockResolvedValue({ acquired: true, token: 'test-token' });
    releaseMock.mockResolvedValue(true);
    extendMock.mockResolvedValue(true);
    checkStateMock.mockResolvedValue('closed');
    tryAcquireBucketMock.mockResolvedValue(true);
    releaseBucketMock.mockResolvedValue(undefined);
  });

  it('does not touch the DB or attempt delivery when the lock cannot be acquired', async () => {
    acquireMock.mockResolvedValue({ acquired: false, token: 'irrelevant' });
    const job = makeJob();

    // Now throws DelayedError so BullMQ re-queues for retry rather than
    // silently acking the job as "succeeded" (which would drop it from the
    // queue and leave the delivery unreachable).
    await expect(processDelivery(job)).rejects.toThrow();

    expect(getForDeliveryMock).not.toHaveBeenCalled();
    expect(deliverMock).not.toHaveBeenCalled();
    expect(recordAttemptMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled(); // never held the lock, nothing to release
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1); // re-delayed for retry
  });

  it('acks without an HTTP call when the delivery is already DELIVERED', async () => {
    getForDeliveryMock.mockResolvedValue(makeDelivery('DELIVERED'));

    await processDelivery(makeJob());

    expect(deliverMock).not.toHaveBeenCalled();
    expect(transitionMock).not.toHaveBeenCalled();
    expect(recordAttemptMock).not.toHaveBeenCalled();
    // The lock was acquired to do this re-read, so it must be released —
    // an early ack is not an excuse to leak the lock for 60s.
    expect(releaseMock).toHaveBeenCalledWith('d1', 'test-token');
  });

  it('acks without an HTTP call when the delivery is already in the DLQ', async () => {
    getForDeliveryMock.mockResolvedValue(makeDelivery('DLQ'));

    await processDelivery(makeJob());

    expect(deliverMock).not.toHaveBeenCalled();
    expect(transitionMock).not.toHaveBeenCalled();
    expect(recordAttemptMock).not.toHaveBeenCalled();
    expect(releaseMock).toHaveBeenCalledWith('d1', 'test-token');
  });

  it('acks without an HTTP call when the delivery no longer exists', async () => {
    getForDeliveryMock.mockResolvedValue(null);

    await processDelivery(makeJob());

    expect(deliverMock).not.toHaveBeenCalled();
    expect(transitionMock).not.toHaveBeenCalled();
    expect(recordAttemptMock).not.toHaveBeenCalled();
    expect(releaseMock).toHaveBeenCalledWith('d1', 'test-token');
  });

  it('proceeds to deliver when the delivery is PENDING', async () => {
    getForDeliveryMock.mockResolvedValue(makeDelivery('PENDING'));
    deliverMock.mockResolvedValue({ status: 200, body: 'ok', latencyMs: 12 });

    await processDelivery(makeJob());

    expect(deliverMock).toHaveBeenCalledTimes(1);
    expect(transitionMock).toHaveBeenCalledWith('d1', 'PENDING', 'DELIVERING', 'worker', 'attempt_1');
    expect(recordAttemptMock).toHaveBeenCalledTimes(1);
    const recorded = recordAttemptMock.mock.calls[0]?.[0];
    expect(recorded.outcome).toBe('SUCCESS');
    expect(recorded.toStatus).toBe('DELIVERED');
    expect(recorded.nextAttemptAt).toBeNull();
    expect(releaseMock).toHaveBeenCalledWith('d1', 'test-token');
  });

  it("numbers the attempt from the delivery's persisted attempt_count, not job.attemptsMade", async () => {
    // Simulates exactly what a DLQ manual retry looks like: a brand new
    // BullMQ job (attemptsMade === 0, from makeJob()) for a delivery that
    // already has 5 attempts on record. The audit trail must continue at
    // 6, not restart at 1.
    getForDeliveryMock.mockResolvedValue(makeDelivery('PENDING', 5));
    deliverMock.mockResolvedValue({ status: 200, body: 'ok', latencyMs: 12 });

    await processDelivery(makeJob());

    expect(transitionMock).toHaveBeenCalledWith('d1', 'PENDING', 'DELIVERING', 'worker', 'attempt_6');
    const recorded = recordAttemptMock.mock.calls[0]?.[0];
    expect(recorded.attemptNumber).toBe(6);
  });

  // The "heartbeat loses the lock mid-flight -> LOCK_LOST, never DELIVERED"
  // path needs the setInterval inside withLockHeartbeat to actually fire.
  // Driving that with fake timers in a mocked unit test is exactly the
  // kind of thing that looks right and silently isn't; it's covered for
  // real (real Redis, real heartbeat, no fake timers) in
  // test/integration/lock-expiry.test.ts instead.

  it('breaker open: records CIRCUIT_OPEN, consumes an attempt, never calls the endpoint', async () => {
    getForDeliveryMock.mockResolvedValue(makeDelivery('PENDING'));
    checkStateMock.mockResolvedValue('open');

    await expect(processDelivery(makeJob())).rejects.toThrow();

    expect(deliverMock).not.toHaveBeenCalled();
    expect(transitionMock).not.toHaveBeenCalled(); // never transitions to DELIVERING
    expect(tryAcquireBucketMock).not.toHaveBeenCalled(); // breaker short-circuits before the bucket check
    expect(recordAttemptMock).toHaveBeenCalledTimes(1);
    const recorded = recordAttemptMock.mock.calls[0]?.[0];
    expect(recorded.outcome).toBe('CIRCUIT_OPEN');
    expect(recorded.toStatus).toBe('FAILED');
    expect(recorded.errorMessage).toBe('circuit_open');
    expect(releaseMock).toHaveBeenCalledWith('d1', 'test-token');
  });

  it('rate limit exhausted: delays the job, writes zero rows, never calls the endpoint', async () => {
    getForDeliveryMock.mockResolvedValue(makeDelivery('PENDING'));
    tryAcquireBucketMock.mockResolvedValue(false);
    const job = makeJob();

    await expect(processDelivery(job)).rejects.toThrow();

    expect(deliverMock).not.toHaveBeenCalled();
    expect(transitionMock).not.toHaveBeenCalled();
    expect(recordAttemptMock).not.toHaveBeenCalled(); // the whole point — no attempt, no transition
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
    expect(releaseBucketMock).not.toHaveBeenCalled(); // never acquired a token, nothing to release
    expect(releaseMock).toHaveBeenCalledWith('d1', 'test-token'); // the lock still gets released
  });

  it('probe success: reports onProbeResult(true) and still records the successful attempt', async () => {
    getForDeliveryMock.mockResolvedValue(makeDelivery('PENDING'));
    checkStateMock.mockResolvedValue('probe');
    deliverMock.mockResolvedValue({ status: 200, body: 'ok', latencyMs: 12 });

    await processDelivery(makeJob());

    expect(onProbeResultMock).toHaveBeenCalledWith('ep1', true);
    expect(recordFailureMock).not.toHaveBeenCalled();
    expect(releaseBucketMock).toHaveBeenCalledWith('ep1');
  });

  it('probe failure: reports onProbeResult(false), not recordFailure', async () => {
    getForDeliveryMock.mockResolvedValue(makeDelivery('PENDING'));
    checkStateMock.mockResolvedValue('probe');
    deliverMock.mockResolvedValue({ status: 503, body: 'down', latencyMs: 5 });

    await expect(processDelivery(makeJob())).rejects.toThrow();

    expect(onProbeResultMock).toHaveBeenCalledWith('ep1', false);
    expect(recordFailureMock).not.toHaveBeenCalled();
  });

  it('closed breaker, real failure: feeds recordFailure, not onProbeResult', async () => {
    getForDeliveryMock.mockResolvedValue(makeDelivery('PENDING'));
    deliverMock.mockResolvedValue({ status: 500, body: 'err', latencyMs: 5 });

    await expect(processDelivery(makeJob())).rejects.toThrow();

    expect(recordFailureMock).toHaveBeenCalledWith('ep1');
    expect(onProbeResultMock).not.toHaveBeenCalled();
  });
});
