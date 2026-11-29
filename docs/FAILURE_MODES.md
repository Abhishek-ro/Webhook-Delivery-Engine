# Failure modes

What breaks in a webhook delivery system, what this one does about it, and which test proves it.

Every claim below points at a test file in this repo. Where I did **not** test something, it says so in [Known limits](#known-limits).

## The guarantee

- **At-least-once.** Every event the API accepts (202) ends up either `DELIVERED` or in the DLQ, as long as Redis keeps its data and no job stalls twice. Outside those two conditions a delivery can get stuck. Both are in [Known limits](#known-limits).
- **Only accepted events are covered.** A `429` is a rejected request the client can retry. It is not a lost event.
- **Not exactly-once.** If a request goes out and we never see the answer, we can't know if the receiver processed it. A lost ack looks exactly like a lost request, so the sender can't tell them apart. So we send again.
- **Duplicates are expected, and receivers can dedupe.** Every attempt for a delivery carries the same `X-Webhook-Id` (the delivery id). Receivers should use it as their dedupe key.

## How the tests run

- **Integration tests** (`test/integration`, `test/invariants`) run in CI on every push. Real Postgres + Redis via docker compose.
- **Chaos tests** (`test/chaos`) kill, pause and flush real containers. They run locally with `make chaos` (or `pnpm test:chaos`), one scenario at a time. They are not in CI.
- Every chaos scenario ends by running the [audit invariants](#audit-invariants) against the database.
- Timings are shortened for tests in `docker-compose.yml` (e.g. `LOCK_TTL_MS=10s`, `BULLMQ_LOCK_DURATION_MS=15s`). The defaults in `src/shared/config.ts` are longer.

---

## 1. API crashes after the DB commit, before the job is queued

**What breaks:** event and delivery rows are saved, but the job never reaches the queue. Without a fix, that delivery sits forever.

**What happens:**
- The delivery row is saved with `enqueued=false` and only counts as queued once the job is really on the queue.
- A reconciler runs every 30s, finds rows still `enqueued=false` that are older than a 60s grace period, and enqueues them.
- It claims rows with `FOR UPDATE SKIP LOCKED`, so two reconciler runs at once can't enqueue the same delivery twice.

**Proof:**
- `test/integration/crash.test.ts` - a delivery left at `enqueued=false` gets picked up by the reconciler.
- `test/integration/reconciler.test.ts` - two concurrent ticks produce exactly one job.

## 2. API crashes before the DB commit

**What breaks:** nothing was saved, and the client never got a 202.

**What happens:** the client retries with the same `Idempotency-Key`. Nothing exists yet, so it's just a normal first insert.

**Proof:** no dedicated crash test. This path is the same idempotent-insert path covered in #3.

## 3. Duplicate POSTs (client retries)

**What breaks:** the same event gets submitted twice and would be delivered twice.

**What happens:**
- Fast path: Redis `SET NX` on the idempotency key.
- If Redis has lost the key, the Postgres unique constraint (`uq_events_client_idem`) catches it.
- Both paths return the same `event_id`.

**Proof:**
- `test/integration/duplicate.test.ts` - Redis fast path, and the case where Redis is flushed between the two POSTs.
- `test/chaos/redis-flush-dup.test.ts` - same thing as a chaos scenario.

## 4. Worker dies mid-delivery

**What breaks:** a worker picked up the job and then the process was killed.

**What happens:**
- BullMQ's job lock expires and the stalled-job checker puts the job back on the queue.
- A new worker picks it up and re-reads the delivery status before doing anything.
- The worker allows one stall per job (`maxStalledCount: 1`). If the same job stalls a second time, BullMQ fails it outright and does not run it again. That case is not handled, see [Known limits](#known-limits).

**Proof:** `test/integration/worker-kill.test.ts` - two workers, endpoint that takes 8s to answer, `docker kill` on one worker about 2s in. The other worker finishes the delivery within 45s.

**Caveat:** this kills the worker while the HTTP call is in flight. See the duplicate window in [Known limits](#known-limits).

## 5. Worker freezes (GC pause, frozen container)

**What breaks:** the worker isn't dead, just stuck, and wakes up later thinking it still owns the job. This is the nastier one.

**What happens:**
- While it's frozen, its Redis lock and BullMQ lock both expire, and another worker takes over and finishes.
- When the frozen worker wakes up, `UNIQUE (delivery_id, attempt_number)` stops it from writing a second attempt row.
- The delivery is never marked `DELIVERED` twice.

**Proof:** `test/chaos/stall-job.test.ts` - `docker pause` on one of two workers past the lock duration, then unpause. The test file says up front what it can't predict: which timer fires first when the process resumes. So the assertion doesn't depend on it. It relies on the DB constraint and the audit invariants instead.

## 6. The HTTP call takes longer than the lock

**What breaks:** a slow receiver keeps the call open past the lock TTL, and a second worker could grab the same delivery.

**What happens:**
- The worker holds a per-delivery Redis lock (`wh:lock:{deliveryId}`, 60s TTL by default).
- A heartbeat extends it every 20s. Extend and release are token-checked in Lua, so a worker can't release or extend someone else's lock.
- If the lock is lost anyway, the worker aborts, records `LOCK_LOST`, and the delivery is retried.

**Proof:**
- `test/integration/lock.test.ts` - wrong token can't release; release fails after the TTL expired and someone else took the lock; extend fails after expiry; extend refreshes the TTL.
- `test/integration/lock-expiry.test.ts` and `test/chaos/lock-expiry.test.ts` - `LOCK_LOST`, then a later attempt succeeds, status is never corrupt, invariants hold.

## 7. Receiver returns 5xx or times out

**What happens:**
- Delivery goes to `FAILED` and is retried with jittered backoff. The waits after attempts 1 to 4 are based on 10s, 30s, 2m and 10m, and each real wait is a random point between half the base and the full base.
- 5 attempts total. The 5th failure goes straight to the DLQ, so there is no wait after it. The config list also has a 1h value, but it is never reached: the number of attempts is the length of that list.
- So a delivery that keeps failing reaches the DLQ roughly 6 to 13 minutes after its first attempt.

**Proof:** `test/integration/retry.test.ts` - endpoint fails twice then recovers. The attempt gaps land inside the expected jitter windows (5-10s, then 15-30s).

## 8. Receiver is down for a while (circuit breaker)

**What breaks:** hammering a dead endpoint wastes workers and makes recovery slower.

**What happens:**
- 20 failures within 5 minutes opens the breaker for that endpoint.
- While open, attempts are recorded as `CIRCUIT_OPEN` and never touch the endpoint.
- After 60s one probe request is allowed (the probe is elected with a Redis `SET NX`). Success closes the breaker. A failed probe re-opens it immediately.
- **Trade-off:** `CIRCUIT_OPEN` attempts use up the same 5-attempt budget as real HTTP attempts. That is intended (see ARCHITECTURE.md), but it has a cost: under a long outage, deliveries reach the DLQ sooner, and some get there with fewer than 5 real HTTP calls. The abuse run showed exactly that.
- The alternative is to not count breaker skips as attempts. Deliveries would then wait out the outage instead of going to the DLQ early, but they could sit in the queue for as long as the endpoint stays down. I haven't changed it. The observation is in [LOADTEST.md](../LOADTEST.md).

**Proof:**
- `test/integration/breaker.test.ts` - 20 failures open the breaker, `CIRCUIT_OPEN` attempts never reach the endpoint, a good probe closes it; and a failed probe re-opens it right away.
- The abuse run in [LOADTEST.md](../LOADTEST.md) (30% error rate) tripped the breaker and put 1,564 deliveries in the DLQ.

## 9. Retries exhausted (DLQ) and manual retry

**What happens:**
- After 5 failed attempts the delivery goes to `DLQ` and the alert hook runs.
- A manual retry through the API resets the retry budget and re-enqueues the job.
- The re-enqueue uses a fresh job id (`{deliveryId}:retry:{timestamp}`). BullMQ silently ignores `add()` when the job id has been seen before, so reusing the old id means the retry just never happens.

**Proof:**
- `test/integration/dlq.test.ts` - 5 forced failures end in `DLQ`, the job is in the DLQ queue, the alert path runs.
- `test/integration/dlq-retry.test.ts` - fix the endpoint, retry via API, delivery goes to `DELIVERED`, attempt numbering continues.
- `test/integration/dlq-jobid-trap.test.ts` - demonstrates the job-id problem, which is why the retry API generates a new id.
- `test/chaos/dlq-chaos.test.ts` - DLQ path under chaos.

## 10. Redis goes down

**What breaks:** the queue and the locks disappear for a bit.

**What happens:**
- Events that got a 202 are already in Postgres. Anything not yet on the queue sits at `enqueued=false` and the reconciler picks it up once Redis is back.
- Requests that were in flight at the moment Redis died can fail with connection errors. The client is expected to retry with the same `Idempotency-Key`, which is safe (see #3).

**Proof:** `test/chaos/kill-redis.test.ts` - 200 events in flight, Redis killed for 10s. The test client retries failed POSTs with the same idempotency key. In the end all 200 exist in Postgres and all reach `DELIVERED`, and the invariants hold.

**Limit:** see [Known limits](#known-limits) for what this test doesn't cover.

## 11. Postgres goes down

**What happens:** the API answers `503 STORAGE_UNAVAILABLE` instead of accepting events it can't store. The client retries.

**Proof:** only a unit-level test: `test/api/events.test.ts` makes the DB lookup throw and checks for the 503. **I have not run a chaos test that actually kills Postgres.**

## 12. A retried job for something already delivered

**What breaks:** a stale or duplicate job shows up for a delivery that's already `DELIVERED`.

**What happens:** after taking the lock, the worker re-reads the status. If it's already `DELIVERED`, it acks the job without calling the endpoint.

**Proof:** `test/chaos/double-processing.test.ts` - re-add a job for a delivered delivery, zero new HTTP calls.

## 13. Slow or rate-limited receivers, and overload

**Per-endpoint rate limit:**
- A token bucket per endpoint. A job that can't get a token is pushed back about 5s and does **not** use up an attempt.
- `test/integration/ratelimit.test.ts` - a rate-limited pickup writes zero attempt or transition rows, and both deliveries still arrive.

**Ingest backpressure:**
- When queued + delayed jobs go past 50,000, the API sheds new events with `429` instead of building an unbounded backlog. It resumes `202` once the queue drains.
- `test/integration/backpressure.test.ts` covers shedding and resuming.
- This is also what you see in the baseline load test (2,000 virtual users, 15 minutes, one laptop): about 70% of requests got a 429 (see [LOADTEST.md](../LOADTEST.md)). Those events were never accepted, so they are outside the delivery guarantee. The "zero loss" result from that run means every accepted event was delivered.

---

## Audit invariants

Five SQL checks, defined in `test/invariants/checks.ts` and in [SCHEMA.md](../SCHEMA.md) section 1.7. All five must return zero rows. They run after every chaos scenario.

- **I1:** no delivery is marked `DELIVERED` twice.
- **I2:** no gaps in attempt numbering.
- **I3:** `attempt_count` matches the real number of attempt rows.
- **I4:** nothing is stuck in `DELIVERING` for more than 5 minutes.
- **I5:** every `DELIVERED` delivery has a `SUCCESS` attempt.

`test/invariants/audit.test.ts` runs them on their own too.

## Known limits

Things I know are not covered, or not solved.

- **Duplicates can happen.** If the receiver processes a request but we crash or time out before recording the 200, the delivery is sent again. This is the accepted duplicate window. Receivers must dedupe on `X-Webhook-Id`. If a receiver ignores it and isn't idempotent, the only real safety net is reconciliation on their side.
- **Worker kill is tested mid-request, not after the 200.** `worker-kill.test.ts` kills the worker while the call is in flight. There is no test that kills it in the tiny window after the receiver answered 200 but before we wrote `DELIVERED`. The design says that window produces a resend. I haven't forced it in a test.
- **The freeze test leans on invariants.** I can't predict which timer fires first when a frozen worker resumes (see #5), so the test checks the outcome, not the order.
- **Postgres death isn't chaos-tested** (see #11).
- **Redis losing its data isn't covered.** Redis runs with append-only persistence, and the chaos test restarts the same container, so data survives. Even with persistence, a hard crash can lose about the last second of writes. If Redis came back empty, jobs already sitting in the queue would be gone. The reconciler only looks at rows marked `enqueued=false`, so it wouldn't re-queue those. Not handled, not tested.
- **A job that stalls twice can leave a delivery stuck.** The worker uses `maxStalledCount: 1`. If the same job stalls a second time, BullMQ fails it without running it and without a retry. The DLQ handler only acts once all 5 attempts are used, so it ignores this, and the delivery is left unfinished (typically `DELIVERING`) with no job. The reconciler doesn't look at it. Audit invariant I4 is what would flag it. I found this by reading the code and BullMQ's source, and there is no test for it.
- **One possible fix for both of the above:** have the reconciler also sweep unfinished deliveries that have no job in the queue. I haven't built that.
- **Single Redis, single Postgres.** No failover for either.
- **Load tests are not chaos tests.** The 2,000-VU baseline run (15 minutes, one laptop) is about throughput and saturation, not failure injection. On a single laptop the API saturates well below 100 VUs: in that run ingest p95 was 10.86s and only about 30% of requests were accepted. All load numbers in this doc come from that run and are defined in [LOADTEST.md](../LOADTEST.md).
- **Chaos tests are not in CI.** They need to kill and pause containers and run serially, so right now I run them by hand.
