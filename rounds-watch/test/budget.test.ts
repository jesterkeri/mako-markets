// The subrequest budget of one run, pinned (wrangler.toml [limits] subrequests = 20; Cloudflare counts every fetch AND every
// Durable Object call). The worst path is driven through the Worker's own scheduled(): nine two-sided rounds all due
// and unchecked (four get their two report checks), Telegram down so the Healthchecks page cursor also moves.
// Adding a request to a run must change the pinned number here on purpose.
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DO_CALLS, MAX_REQUESTS, WORST_CASE_SUBREQUESTS } from '../src/constants';
import { STATUS } from '../src/abi';
import worker, { type Env } from '../src/index';
import { MAX_CHECKS_PER_RUN } from '../src/run';
import wranglerToml from '../wrangler.toml?raw';
import { freshWorld, makeFetch, type World } from './world';

const LIMIT = Number(/^subrequests\s*=\s*(\d+)/m.exec(wranglerToml)?.[1]);
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe('subrequests in one run', () => {
  it('reads the limit from wrangler.toml, and the computed worst case fits it', () => {
    expect(LIMIT).toBeGreaterThan(0);
    expect(WORST_CASE_SUBREQUESTS).toBe(MAX_REQUESTS + DO_CALLS);
    expect(WORST_CASE_SUBREQUESTS).toBeLessThanOrEqual(LIMIT);
  });

  it('the worst path makes exactly 13 requests and 3 Durable Object calls, under the net cap and the limit', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const w: World = freshWorld();
    w.now = nowS * 1000; // the fake chain's head block is at the same time as the Worker's clock (adversary pass 12)
    // started 50 minutes ago, 15-minute rounds: closed 35 minutes ago, past the 30-minute alert
    w.rounds = Array.from({ length: 9 }, () => ({ start: nowS - 3000, status: STATUS.Active, up: 1n, down: 1n }));
    const chain = makeFetch(w);
    const counted = { fetches: 0, telegram: 0, healthchecks: 0 };
    globalThis.fetch = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      counted.fetches++;
      const url = String(input);
      if (url.startsWith('https://api.telegram.org/')) {
        counted.telegram++;
        return Promise.resolve(Response.json({ ok: false }));
      }
      if (url.startsWith('https://hc.example')) {
        counted.healthchecks++;
        return Promise.resolve(new Response('OK'));
      }
      return chain(input, init);
    } as typeof fetch;
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const doCalls: string[] = [];
    const real = (env as unknown as Env).WATCH_STATE;
    const wrapped = {
      idFromName: (n: string) => real.idFromName(n),
      get: (id: DurableObjectId) => {
        const stub = real.get(id);
        return {
          acquire: (now: number) => (doCalls.push('acquire'), stub.acquire(now)),
          commit: (t: number, m: never, now: number) => (doCalls.push('commit'), stub.commit(t, m, now)),
          advanceHcCursor: (f: number, n: number) => (doCalls.push('advanceHcCursor'), stub.advanceHcCursor(f, n)),
        };
      },
    } as unknown as Env['WATCH_STATE'];
    const testEnv: Env = {
      ...(env as unknown as Env),
      WATCH_STATE: wrapped,
      TELEGRAM_BOT_TOKEN: '1:test-only',
      TELEGRAM_CHAT_ID: '1',
      HEALTHCHECKS_PING_URL: 'https://hc.example/test-only',
      DATASTREAMS_API_KEY: 'test-only',
      DATASTREAMS_API_SECRET: 'test-only',
      RPC_URL: 'https://rpc.test',
      DATASTREAMS_URL: 'https://ds.test',
      ROUNDS_ADDRESS: '0x00000000000000000000000000000000000A11CE',
    };
    await worker.scheduled({ scheduledTime: Date.now(), cron: '*/5 * * * *', noRetry() {} } as ScheduledController, testEnv);

    expect(w.requests.ds).toBe(2 * MAX_CHECKS_PER_RUN);
    expect(counted.telegram).toBe(1);
    expect(counted.healthchecks).toBe(1);
    expect(w.requests.rpc).toBe(3); // the head read (count, duration, block), the round reads, the wallet balances and house state
    expect(counted.fetches).toBe(13);
    expect(doCalls).toEqual(['acquire', 'commit', 'advanceHcCursor']);
    expect(counted.fetches).toBeLessThanOrEqual(MAX_REQUESTS);
    expect(counted.fetches + doCalls.length).toBeLessThanOrEqual(LIMIT);
  });
});
