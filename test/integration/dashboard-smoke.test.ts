import { describe, it, expect } from 'vitest';

const DASHBOARD_URL = process.env['DASHBOARD_URL'] ?? 'http://localhost:8080';

describe('dashboard smoke', () => {
  it('GET / returns the SPA bundle', async () => {
    const res = await fetch(DASHBOARD_URL + '/');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<div id="root">');
    expect(html).toContain('Webhook Delivery Engine');
  }, 10_000);

  it('GET /api/v1/stats proxies through nginx to the API', async () => {
    const res = await fetch(DASHBOARD_URL + '/api/v1/stats');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { deliveries: Record<string, number>; backpressure_active: boolean };
    expect(typeof body.deliveries).toBe('object');
    expect(typeof body.backpressure_active).toBe('boolean');
  }, 10_000);

  it('GET /api/v1/deliveries proxies and returns data array', async () => {
    const res = await fetch(DASHBOARD_URL + '/api/v1/deliveries?limit=1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[]; next_cursor: string | null };
    expect(Array.isArray(body.data)).toBe(true);
    expect('next_cursor' in body).toBe(true);
  }, 10_000);
});
