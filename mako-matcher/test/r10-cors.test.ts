// Codex MATCHER R10 F4: plan 6.2 has the browser POST orders straight to the Worker and read the book from it, but the
// Worker answered no preflight and sent no Access-Control-Allow-Origin, so a page on another origin could do neither.
// The two public routes now answer Mako's own sites (owner 2026-12-04: not any origin), echoing the allowed origin with
// Vary: Origin; any other origin gets no Access-Control-Allow-Origin. The secret-guarded routes (cancel, restart)
// answer no preflight, so a browser cannot call them across origins.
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
    expect(r.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(r.headers.get('access-control-allow-methods')).toContain('POST');
    expect(r.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('content-type');
  });
  it('the book route answers a preflight too', async () => {
    const r = await req('/book/1', { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'GET' } });
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });
  it('an order POST carries the header on success and on refusal', async () => {
    await fresh('1');
    const ask = vec('directMakerSell');
    const ok = await req('/market/1/orders', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify(body(ask.order, ask.signature)) });
    expect(ok.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    const bad = await req('/market/1/orders', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: '{' });
    expect(bad.status).toBe(400);
    expect(bad.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    const id = await req('/market/01/orders', { method: 'POST', headers: { origin: ORIGIN }, body: '{}' });
    expect(id.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    void fund;
  });
  it('the book GET carries the header, fresh and from the cache copy', async () => {
    await fresh('7');
    const a = await req('/book/7', { headers: { origin: ORIGIN } });
    expect(a.status).toBe(200);
    expect(a.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    const b = await req('/book/7', { headers: { origin: ORIGIN } });
    expect(b.headers.get('access-control-allow-origin')).toBe(ORIGIN);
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

describe('owner 2026-12-04: only Mako\'s own sites', () => {
  const OTHER = 'https://evil.example';
  it('every listed origin is echoed back, with Vary: Origin', async () => {
    for (const o of ['https://makomarket.xyz', 'https://www.makomarket.xyz', 'https://beta.makomarket.xyz', 'http://localhost:3000', 'http://localhost:3001']) {
      const r = await req('/book/1', { method: 'OPTIONS', headers: { origin: o, 'access-control-request-method': 'GET' } });
      expect(r.headers.get('access-control-allow-origin'), o).toBe(o);
      expect(r.headers.get('vary'), o).toContain('Origin');
    }
  });
  it('another origin gets no allow-origin header on the preflight, the POST or the book', async () => {
    const pre = await req('/market/1/orders', { method: 'OPTIONS', headers: { origin: OTHER, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
    expect(pre.headers.get('access-control-allow-origin')).toBeNull();
    await fresh('3');
    const ask = vec('directMakerSell');
    const post = await req('/market/3/orders', { method: 'POST', headers: { origin: OTHER, 'content-type': 'application/json' }, body: JSON.stringify(body(ask.order, ask.signature)) });
    expect(post.headers.get('access-control-allow-origin')).toBeNull();
    expect(post.headers.get('vary')).toContain('Origin');
    const book = await req('/book/3', { headers: { origin: OTHER } });
    expect(book.headers.get('access-control-allow-origin')).toBeNull();
  });
  it('near misses are refused: other scheme, port, subdomain or a suffix', async () => {
    for (const o of ['http://makomarket.xyz', 'https://makomarket.xyz:8443', 'https://x.makomarket.xyz', 'https://makomarket.xyz.evil.example', 'null']) {
      const r = await req('/book/1', { method: 'OPTIONS', headers: { origin: o, 'access-control-request-method': 'GET' } });
      expect(r.headers.get('access-control-allow-origin'), o).toBeNull();
    }
  });
  it('a request from the same allowed origin after another origin still gets its own header (the book cache keeps no origin)', async () => {
    await fresh('4');
    await req('/book/4', { headers: { origin: OTHER } });
    const r = await req('/book/4', { headers: { origin: ORIGIN } });
    expect(r.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });
});
