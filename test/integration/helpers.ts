import { pool } from '../../src/db/pool.js';

// These three env vars exist because the API/test-receiver have two
// different addresses depending on who's calling:
//  - this test file runs on the host (or in the CI runner) and reaches the
//    API and the receiver's _requests/_reset endpoints via their published
//    ports (localhost:3000 / localhost:4000);
//  - the *worker* container delivers webhooks from inside the compose
//    network, where "localhost" doesn't reach the receiver — it has to use
//    the service name, http://test-receiver:4000. That's the URL we must
//    register on the endpoint, not the host-facing one.
const API_BASE_URL = process.env['API_BASE_URL'] ?? 'http://localhost:3000';
export const RECEIVER_BASE_URL = process.env['RECEIVER_BASE_URL'] ?? 'http://localhost:4000';
export const RECEIVER_INTERNAL_URL =
  process.env['RECEIVER_INTERNAL_URL'] ?? 'http://test-receiver:4000';
export const TEST_SIGNING_SECRET =
  process.env['TEST_RECEIVER_SECRET'] ?? 'whsec_test_receiver_secret';

export interface EndpointRecord {
  id: string;
  client_id: string;
  url: string;
  signing_secret: string;
  is_active: boolean;
}

export async function registerEndpoint(opts: {
  clientId: string;
  path: string;
  secret?: string;
}): Promise<EndpointRecord> {
  const res = await fetch(`${API_BASE_URL}/v1/endpoints`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: opts.clientId,
      url: `${RECEIVER_INTERNAL_URL}${opts.path}`,
      signing_secret: opts.secret ?? TEST_SIGNING_SECRET,
    }),
  });
  if (!res.ok) {
    throw new Error(`registerEndpoint failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as EndpointRecord;
}

export interface PostEventResult {
  event_id: string;
  delivery_id: string;
  status: string;
  duplicate: boolean;
}

export async function postEvent(opts: {
  endpointId: string;
  idempotencyKey: string;
  eventType?: string;
  payload?: Record<string, unknown>;
}): Promise<PostEventResult> {
  const res = await fetch(`${API_BASE_URL}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': opts.idempotencyKey },
    body: JSON.stringify({
      endpoint_id: opts.endpointId,
      event_type: opts.eventType ?? 'test.event',
      payload: opts.payload ?? { source: 'integration-test' },
    }),
  });
  const body = (await res.json()) as PostEventResult;
  if (res.status !== 200 && res.status !== 202) {
    throw new Error(`postEvent failed: ${res.status} ${JSON.stringify(body)}`);
  }
  return body;
}

/** Polls Postgres directly — the only source of truth for delivery status. */
export async function waitForStatus(
  deliveryId: string,
  status: string,
  timeoutMs = 60_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const result = await pool.query<{ status: string }>(
      `SELECT status FROM deliveries WHERE id = $1`,
      [deliveryId],
    );
    last = result.rows[0]?.status ?? '';
    if (last === status) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `waitForStatus timed out: delivery ${deliveryId} never reached ${status} (last seen: ${last || 'no row'})`,
  );
}

export interface ReceiverLogEntry {
  id: string | null;
  attempt: number | null;
  ts: number | null;
  path: string;
  body: unknown;
  validSignature: boolean;
  receivedAt: string;
}

export async function receiverRequests(webhookId: string): Promise<ReceiverLogEntry[]> {
  const res = await fetch(`${RECEIVER_BASE_URL}/_requests?webhook_id=${encodeURIComponent(webhookId)}`);
  const body = (await res.json()) as { requests: ReceiverLogEntry[] };
  return body.requests;
}

export async function resetReceiver(): Promise<void> {
  await fetch(`${RECEIVER_BASE_URL}/_reset`, { method: 'POST' });
}

export interface TransitionRow {
  from_status: string | null;
  to_status: string;
  actor: string;
  reason: string | null;
}

export async function getTransitions(deliveryId: string): Promise<TransitionRow[]> {
  const result = await pool.query<TransitionRow>(
    `SELECT from_status, to_status, actor, reason
     FROM delivery_transitions
     WHERE delivery_id = $1
     ORDER BY id ASC`,
    [deliveryId],
  );
  return result.rows;
}

/**
 * Builds a delivery that has exhausted every attempt and landed in the DLQ
 * — the starting state every DLQ test needs. Drives processDelivery / the
 * dlqHandler directly, in-process, attempt by attempt, rather than posting
 * through the real API and waiting out the real (10s -> 1h) backoff
 * schedule on the live worker containers, which would make a basic DLQ test
 * take over an hour. The /fail/503 calls themselves are real HTTP requests
 * to the real test-receiver — only the *scheduling* is faked.
 */
export async function buildExhaustedDelivery(opts: {
  clientId: string;
  path: string;
}): Promise<{ deliveryId: string; endpointId: string }> {
  const { config } = await import('../../src/shared/config.js');
  const { processDelivery } = await import('../../src/worker/processor.js');
  const { handleFailed } = await import('../../src/worker/dlqHandler.js');

  const ep = await pool.query<{ id: string }>(
    `INSERT INTO endpoints (client_id, url, signing_secret)
     VALUES ($1, $2, $3)
     RETURNING id`,
    [opts.clientId, `${RECEIVER_BASE_URL}${opts.path}`, TEST_SIGNING_SECRET],
  );
  const endpointId = ep.rows[0]!.id;

  const ev = await pool.query<{ id: string }>(
    `INSERT INTO events (client_id, idempotency_key, event_type, payload)
     VALUES ($1, $2, 'test.event', '{}')
     RETURNING id`,
    [opts.clientId, `${opts.clientId}-${Date.now()}`],
  );
  const eventId = ev.rows[0]!.id;

  const dl = await pool.query<{ id: string }>(
    `INSERT INTO deliveries (event_id, endpoint_id, status, enqueued)
     VALUES ($1, $2, 'PENDING', true)
     RETURNING id`,
    [eventId, endpointId],
  );
  const deliveryId = dl.rows[0]!.id;

  await pool.query(
    `INSERT INTO delivery_transitions (delivery_id, from_status, to_status, actor, reason)
     VALUES ($1, NULL, 'PENDING', 'api', 'created')`,
    [deliveryId],
  );

  const maxAttempts = config.BACKOFF_BASE_MS.length;
  for (let i = 0; i < maxAttempts; i++) {
    const fakeJob = { data: { deliveryId }, attemptsMade: i } as unknown as Parameters<
      typeof processDelivery
    >[0];
    await processDelivery(fakeJob).catch(() => {
      // Expected — every attempt against /fail/503 throws so BullMQ would
      // schedule a retry in production. Here we just move on to the next
      // simulated attempt immediately.
    });
  }

  const fakeFinalJob = { data: { deliveryId }, attemptsMade: maxAttempts } as unknown as Parameters<
    typeof handleFailed
  >[0];
  await handleFailed(fakeFinalJob);

  return { deliveryId, endpointId };
}
