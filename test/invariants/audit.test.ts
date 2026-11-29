import { describe, it, expect } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { INVARIANT_QUERIES, assertInvariants } from './checks.js';

// Re-exported here too so a casual reader following "where does
// assertInvariants come from" finds it from the test that names it, even
// though test/invariants/checks.ts (not this file) is the thing other test
// files actually import — see that file's comment for why.
export { assertInvariants };

// SCHEMA.md §1.7: "All five must return zero rows. They are the week-2 exit
// gate." Each invariant gets its own named test so a CI failure says
// "I3 broke", not just "an invariant broke" — that's the whole reason this
// suite exists as five tests and not one loop, even though
// test/chaos/*.test.ts is happy calling assertInvariants() as a single
// pass/fail check.
describe('audit invariants (SCHEMA.md §1.7)', () => {
  for (const [name, sql] of Object.entries(INVARIANT_QUERIES)) {
    it(`${name} — zero rows`, async () => {
      const result = await pool.query(sql);
      expect(result.rows, `offending row(s): ${JSON.stringify(result.rows)}`).toHaveLength(0);
    });
  }
});
