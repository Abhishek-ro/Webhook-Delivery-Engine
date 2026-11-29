import { expect } from 'vitest';
import { pool } from '../../src/db/pool.js';

// SCHEMA.md §1.7 — the five audit invariants, verbatim. Deliberately not a
// .test.ts file: test/invariants/audit.test.ts and every test/chaos/*.test.ts
// scenario both need this same SQL, and importing a *.test.ts file from
// another file would make vitest register its describe/it blocks into
// whichever file imported it — this is the one non-test module that's the
// actual single source, audit.test.ts included.
export const INVARIANT_QUERIES: Record<string, string> = {
  'I1 — no delivery DELIVERED twice': `
    SELECT delivery_id FROM delivery_transitions
    WHERE to_status = 'DELIVERED' GROUP BY delivery_id HAVING count(*) > 1`,
  'I2 — no gaps in attempt numbering': `
    SELECT delivery_id FROM delivery_attempts
    GROUP BY delivery_id HAVING max(attempt_number) != count(*)`,
  'I3 — attempt_count matches delivery_attempts reality': `
    SELECT d.id FROM deliveries d
    LEFT JOIN delivery_attempts a ON a.delivery_id = d.id
    GROUP BY d.id, d.attempt_count HAVING d.attempt_count != count(a.id)`,
  'I4 — no delivery stuck DELIVERING': `
    SELECT id FROM deliveries
    WHERE status = 'DELIVERING' AND updated_at < now() - interval '5 minutes'`,
  'I5 — terminal DELIVERED has a SUCCESS attempt': `
    SELECT d.id FROM deliveries d
    WHERE d.status = 'DELIVERED' AND NOT EXISTS (
      SELECT 1 FROM delivery_attempts a
      WHERE a.delivery_id = d.id AND a.outcome = 'SUCCESS')`,
};

export interface InvariantResult {
  name: string;
  offendingRows: unknown[];
}

/** Runs all five, returns only the ones with offending rows (empty array = all clean). */
export async function checkInvariants(): Promise<InvariantResult[]> {
  const violations: InvariantResult[] = [];
  for (const [name, sql] of Object.entries(INVARIANT_QUERIES)) {
    const result = await pool.query(sql);
    if (result.rows.length > 0) {
      violations.push({ name, offendingRows: result.rows });
    }
  }
  return violations;
}

/** Throws (via vitest's expect) on the first violation found, with the offending rows inline. */
export async function assertInvariants(): Promise<void> {
  const violations = await checkInvariants();
  expect(violations, `invariant(s) violated: ${JSON.stringify(violations)}`).toHaveLength(0);
}
