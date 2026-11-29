import { describe, it, expect } from 'vitest';
import { webhookBackoff } from '../../src/queue/backoff.js';
import { config } from '../../src/shared/config.js';

const SAMPLES = 1000;
const MEAN_TOLERANCE = 0.05;

describe('webhookBackoff', () => {
  config.BACKOFF_BASE_MS.forEach((base, idx) => {
    const attempt = idx + 1;

    describe(`attempt ${attempt} (base ${base}ms)`, () => {
      const samples = Array.from({ length: SAMPLES }, () => webhookBackoff(attempt));

      it('every sample is in [base/2, base)', () => {
        for (const v of samples) {
          expect(v).toBeGreaterThanOrEqual(Math.floor(base / 2));
          expect(v).toBeLessThan(base);
        }
      });

      it('mean is within 5% of 0.75 * base', () => {
        const mean = samples.reduce((a, b) => a + b, 0) / SAMPLES;
        const expected = 0.75 * base;
        expect(Math.abs(mean - expected) / expected).toBeLessThan(MEAN_TOLERANCE);
      });
    });
  });
});
