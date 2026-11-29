import { expect } from 'vitest';
import { receiverRequests } from '../integration/helpers.js';

export async function assertExactlyNRequests(deliveryId: string, n: number): Promise<void> {
  const requests = await receiverRequests(deliveryId);
  expect(requests, `expected exactly ${n} request(s) to the receiver for ${deliveryId}`).toHaveLength(n);
}

// The five audit invariants (SCHEMA.md §1.7) live in test/invariants/checks.ts
// — that's the single source test/invariants/audit.test.ts's five named
// tests and every chaos scenario both call into, re-exported here so
// existing imports of `./assertions.js` from the Week 2 Day 4 chaos tests
// don't need to change.
export { assertInvariants } from '../invariants/checks.js';
