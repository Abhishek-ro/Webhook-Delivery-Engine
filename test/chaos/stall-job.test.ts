import { describe, it, expect, afterAll } from 'vitest';
import {
  registerEndpoint,
  postEvent,
  waitForStatus,
  resetReceiver,
  receiverRequests,
} from '../integration/helpers.js';
import { scaleService, serviceContainerIds, pauseContainer, unpauseContainer } from './compose.js';
import { assertInvariants } from './assertions.js';

// The trickiest scenario in the suite, and the one I could least verify by
// reading code alone — flagging that plainly rather than pretending
// otherwise. `docker pause` freezes the container's entire event loop via
// the cgroup freezer, including every JS timer in it: undici's own
// headersTimeout/bodyTimeout *and* our lock heartbeat's setInterval both
// stop ticking. Real wall-clock time keeps moving for Redis and the live
// replica, so by the time we unpause: our Redis lock (LOCK_TTL_MS=10s in
// docker-compose.yml) and BullMQ's own job lock (BULLMQ_LOCK_DURATION_MS=15s)
// have both long expired, and — if the stall checker on the live replica
// did its job — a second worker has already picked this delivery up and
// finished it for real.
//
// ENDPOINT: /timeout/8000 (8s). Must be long enough that worker-1 is still
// mid-call when we pause it — the pre-pause window is ~5s (2s pickup wait +
// 3s worker-2 startup). Must be < HTTP_TIMEOUT_MS (10s) so worker-2's fresh
// delivery call completes within the client timeout.
//
// ORDERING: we scale to 2 BEFORE pausing worker-1. `docker compose up
// --no-recreate` prevents recreating existing containers but still tries to
// START stopped/paused ones — which Docker refuses with "cannot start a
// paused container". Scaling while worker-1 is still running avoids this.
//
// TIMING: docker-compose.yml sets BULLMQ_LOCK_DURATION_MS=15s and
// BULLMQ_STALLED_INTERVAL_MS=5s. Worst-case stall detection:
// 15s (BullMQ lock expires) + 5s (stalled check interval) = 20s from pause.
// Plus 8s for worker-2's fresh delivery. Total worst-case: 28s from pause.
// We wait 35s — enough margin for scheduling variance — then unpause.
//
// What's genuinely uncertain: when the frozen worker's event loop resumes,
// does its heartbeat's overdue tick (which would correctly detect the lock
// is gone and abort, producing LOCK_LOST) run before or after undici reads
// the buffered response from the kernel's TCP receive buffer? Either order
// is a timer race inside a process that just woke up from freeze. In both
// cases the delivery_attempts UNIQUE (delivery_id, attempt_number) constraint
// prevents the frozen worker from writing a duplicate attempt row, so the
// delivery stays in its Worker-2-written terminal state. That's exactly why
// the assertion below doesn't depend on which one fires first — it leans on
// the audit invariants (I1: never DELIVERED twice) the way the checklist
// itself frames this test ("tolerates dup attempt").
describe('chaos: worker stall past lockDuration', () => {
  // Lifted to describe scope so afterAll can clean up even if the test body throws
  // mid-way (e.g. after pause but before unpause).
  let frozenContainerId: string | undefined;

  afterAll(async () => {
    // If the test threw after pausing but before unpausing, make sure the
    // container isn't left paused — a paused container blocks every subsequent
    // chaos scenario that needs a live worker.
    if (frozenContainerId) {
      await unpauseContainer(frozenContainerId).catch(() => undefined);
    }
    // Restore normal replica count so subsequent runs see 2 workers as declared
    // in docker-compose.yml.
    await scaleService('worker', 2).catch(() => undefined);
  });

  it('a worker frozen past BULLMQ_LOCK_DURATION_MS gets its job reassigned; the delivery completes exactly once', async () => {
    await resetReceiver();

    // Force exactly one worker container so it's unambiguous which one
    // gets the job — with the normal 2 replicas there's no way to tell
    // which one BullMQ assigned it to from the outside.
    await scaleService('worker', 1);
    await new Promise((r) => setTimeout(r, 3_000));

    const endpoint = await registerEndpoint({ clientId: 'chaos-stall-test', path: '/timeout/8000' });
    const idemKey = `chaos-stall-${Date.now()}`;
    const { delivery_id: deliveryId } = await postEvent({
      endpointId: endpoint.id,
      idempotencyKey: idemKey,
    });

    // Grab the container ID before scaling — the worker is running at this
    // point, so serviceContainerIds returns reliably.
    [frozenContainerId] = await serviceContainerIds('worker');
    if (!frozenContainerId) {
      throw new Error('expected exactly one worker container after scaling to 1');
    }

    // Give the worker time to pick the job up and start the /timeout/8000 call.
    await new Promise((r) => setTimeout(r, 2_000));

    // Scale to 2 WHILE worker-1 is still running — docker compose can't scale
    // when a replica is paused (it tries to start the paused container, which
    // Docker refuses). Worker-2 will be the one whose stall checker takes over.
    await scaleService('worker', 2);
    // Give worker-2 time to fully start and connect to Redis/BullMQ.
    await new Promise((r) => setTimeout(r, 3_000));

    // Now pause worker-1 — it's ~5s into an 8s call, so it's still mid-flight.
    await pauseContainer(frozenContainerId);

    // Wait past BULLMQ_LOCK_DURATION_MS (15s) + BULLMQ_STALLED_INTERVAL_MS (5s)
    // + delivery time (/timeout/8000 = 8s) + buffer. Worst-case from freeze:
    // lock expires at 15s, stalled check at 20s, delivery done at 28s.
    // We wait 35s to cover any scheduling lag.
    await new Promise((r) => setTimeout(r, 35_000));

    await unpauseContainer(frozenContainerId);
    frozenContainerId = undefined; // prevent double-unpause in afterAll

    const finalStatus = await waitForStatus(deliveryId, 'DELIVERED', 30_000);
    expect(finalStatus).toBe('DELIVERED');

    // The frozen worker may also send a very-late second request once
    // unpaused — an allowed at-least-once duplicate, not a failure. What
    // must hold regardless of how that race landed is the audit invariant:
    // exactly one DELIVERED transition, ever (checked below).
    const requests = await receiverRequests(deliveryId);
    expect(requests.length).toBeGreaterThanOrEqual(1);

    await assertInvariants();
  }, 240_000);
});
