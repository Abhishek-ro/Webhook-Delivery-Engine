import { describe, it, expect } from 'vitest';
import { sign, verify } from '../../src/worker/signature.js';

describe('signature', () => {
  const secret = 'whsec_test_abc123';
  const timestampSeconds = 1781430000;
  const body = '{"event_id":"evt_1","data":{"amount_cents":4200}}';

  it('verify accepts a signature produced by sign with the same inputs', () => {
    const signatureHex = sign(secret, timestampSeconds, body);
    expect(verify(secret, timestampSeconds, body, signatureHex)).toBe(true);
  });

  it('verify rejects a tampered body', () => {
    const signatureHex = sign(secret, timestampSeconds, body);
    const tamperedBody = '{"event_id":"evt_1","data":{"amount_cents":999999}}';
    expect(verify(secret, timestampSeconds, tamperedBody, signatureHex)).toBe(false);
  });

  it('verify rejects a tampered timestamp', () => {
    const signatureHex = sign(secret, timestampSeconds, body);
    expect(verify(secret, timestampSeconds + 1, body, signatureHex)).toBe(false);
  });

  it('verify rejects a signature produced with a different secret', () => {
    const signatureHex = sign('whsec_other_secret', timestampSeconds, body);
    expect(verify(secret, timestampSeconds, body, signatureHex)).toBe(false);
  });

  it('verify rejects malformed hex without throwing', () => {
    expect(verify(secret, timestampSeconds, body, 'not-valid-hex')).toBe(false);
  });
});
