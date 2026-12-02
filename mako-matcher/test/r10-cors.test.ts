// Codex MATCHER R10 F4: plan 6.2 has the browser POST orders straight to the Worker and read the book from it, but the
// Worker answered no preflight and sent no Access-Control-Allow-Origin, so a page on another origin could do neither.
// The two public routes now allow any origin: an order's signature is its only authentication and the book is public,
// and no cookie or credential is ever read, so an origin list would protect nothing. The secret-guarded routes (cancel,
// restart) answer no preflight, so a browser cannot call them across origins.
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/index';
import type { Env } from '../src/env';
import { fresh, fund } from './harness';
import { body, vec } from './vectors';

const ORIGIN = 'https://makomarket.xyz';
const req = (path: string, init: RequestInit = {}) => worker.fetch(new Request(`https://matcher.test${path}`, init), env as Env);

describe('Codex R10 F4: cross-origin browser access to the public routes', () => {
  it('the order route answers the preflight for a JSON POST', async () => {
    const r = await req('/market/1/orders', { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
    expect(r.headers.get('access-control-allow-methods')).toContain('POST');
    expect(r.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('content-type');
  });
  it('the book route answers a preflight too', async () => {
    const r = await req('/book/1', { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'GET' } });
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
  });
  it('an order POST carries the header on success and on refusal', async () => {
    await fresh('1');
    const ask = vec('directMakerSell');
    const ok = await req('/market/1/orders', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify(body(ask.order, ask.signature)) });
    expect(ok.headers.get('access-control-allow-origin')).toBe('*');
    const bad = await req('/market/1/orders', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: '{' });
    expect(bad.status).toBe(400);
    expect(bad.headers.get('access-control-allow-origin')).toBe('*');
    const id = await req('/market/01/orders', { method: 'POST', headers: { origin: ORIGIN }, body: '{}' });
    expect(id.headers.get('access-control-allow-origin')).toBe('*');
    void fund;
  });
  it('the book GET carries the header, fresh and from the cache copy', async () => {
    await fresh('7');
    const a = await req('/book/7', { headers: { origin: ORIGIN } });
    expect(a.status).toBe(200);
    expect(a.headers.get('access-control-allow-origin')).toBe('*');
    const b = await req('/book/7', { headers: { origin: ORIGIN } });
    expect(b.headers.get('access-control-allow-origin')).toBe('*');
  });
  it('the secret-guarded routes answer no preflight', async () => {
    const hash = `0x${'ab'.repeat(32)}`;
    for (const path of [`/market/1/orders/${hash}`, '/market/1/restart']) {
      const r = await req(path, { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': path.endsWith('restart') ? 'POST' : 'DELETE' } });
      expect(r.status, path).not.toBe(204);
      expect(r.headers.get('access-control-allow-origin'), path).toBeNull();
    }
  });
});
