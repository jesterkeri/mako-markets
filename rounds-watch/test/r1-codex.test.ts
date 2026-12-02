// Codex ROUNDS_WATCH R1.
// F1: every request shared the run's 120 s deadline, so slow reads could leave no time for the Healthchecks /fail that
// reports a Telegram failure (send answered `deadline` without a fetch). Reads now stop short of the deadline and the
// request cap, keeping both for the deliveries.
// F5: a missed-slot alert Telegram kept refusing was dropped after 2 days and never said. It now stays pending until
// Telegram confirms it; past SLOT_PENDING_MAX the oldest are dropped and their number is said.
// F6: the 6-hour wallet repeat counted from the run's start, not from when Telegram confirmed the first alert.
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { MAX_REQUESTS } from '../src/constants';
import { BALANCE_REPEAT_MS, SLOT_GRACE_S, SLOT_PENDING_MAX } from '../src/extras';
import { makeNet, send } from '../src/net';
import { healthchecksAccepted, runWatch } from '../src/run';
import { MIN_LEAD_S } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL, makeFetch, RESOLVER, MON, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
});
const iso = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');

describe('F1: a slow run still reaches Healthchecks after Telegram times out', () => {
  it('reads of about 10 s each, then a Telegram timeout: /fail is actually fetched', async () => {
    w.meta.slotSince = 4_000_000_000;
    const nowS = Math.floor(w.now / 1000);
    w.rounds = Array.from({ length: 9 }, () => ({ start: nowS - 3000, status: STATUS.Active, up: 1n, down: 1n }));
    const chain = makeFetch(w);
    const hc: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://api.telegram.org/')) {
        w.now += 10_000;
        throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      }
      if (url.startsWith('https://hc.example')) {
        hc.push(url);
        return new Response('OK');
      }
      w.now += 9_900; // a slow but successful read
      return chain(input, init);
    }) as typeof fetch;
    const net = makeNet(fetchFn, () => w.now, async () => {}, w.now + 120_000, MAX_REQUESTS);
    const o = await runWatch(cfg, {
      ...deps(w),
      net,
      telegram: async (text) => (await send(net, 'https://api.telegram.org/bot1:x/sendMessage', { method: 'POST', body: text }, true)).ok,
      ping: async (kind, body) => healthchecksAccepted(await send(net, kind === 'ok' ? 'https://hc.example/x' : 'https://hc.example/x/fail', { method: 'POST', body }, true)),
    });
    expect(o.status).toBe('telegram-failed');
    expect(hc).toEqual(['https://hc.example/x/fail']);
    expect(net.requests).toBeLessThanOrEqual(MAX_REQUESTS);
  });
});

describe('F5: a missed slot Telegram refuses is kept until it is said', () => {
  const S = 248_547 * INTERVAL;
  const deadline = S - MIN_LEAD_S;
  const at = (s: number) => (w.now = s * 1000);
  const run = () => runWatch(cfg, deps(w));

  it('refused for more than 48 hours, then said once when Telegram recovers', async () => {
    at(S - 3600);
    await run();
    w.telegramOk = false;
    for (let t = deadline + SLOT_GRACE_S; t <= deadline + 50 * 3600; t += 3 * 3600) {
      at(t);
      await run();
    }
    expect(w.meta.slotPending).toContain(S);
    w.telegramOk = true;
    w.messages.length = 0;
    at(deadline + 50 * 3600 + 300);
    await run();
    at(deadline + 50 * 3600 + 600);
    await run();
    expect(w.messages.filter((m) => m.includes(`slot ${iso(S)}`))).toHaveLength(1);
    expect(w.meta.slotPending).not.toContain(S);
  });

  it(`more than ${SLOT_PENDING_MAX} waiting: the oldest are dropped and how many is said`, async () => {
    at(S - 3600);
    await run();
    w.meta.slotPending = Array.from({ length: SLOT_PENDING_MAX + 6 }, (_, i) => S - (i + 1) * INTERVAL);
    at(deadline + SLOT_GRACE_S);
    await run();
    expect(w.messages[0]).toContain('7 older missed Rounds slots could not be said');
    expect(w.meta.slotLost).toBe(0);
    expect(w.meta.slotPending.length).toBeLessThanOrEqual(SLOT_PENDING_MAX);
    expect(w.meta.slotPending).not.toContain(S - (SLOT_PENDING_MAX + 6) * INTERVAL); // the oldest went
  });
});

describe('F6: the wallet repeat counts 6 hours from the confirmed delivery', () => {
  it('first alert delivered 80 s into its run: a fast run 6 h after that run began says nothing; 6 h after delivery, it repeats', async () => {
    w.meta.slotSince = 4_000_000_000;
    w.extras.balances[RESOLVER.toLowerCase()] = 1n * MON;
    const start = w.now;
    const slow = deps(w);
    const inner = slow.telegram;
    slow.telegram = async (t) => {
      w.now += 80_000;
      return inner(t);
    };
    await runWatch(cfg, slow);
    expect(w.messages).toHaveLength(1);
    w.now = start + BALANCE_REPEAT_MS;
    await runWatch(cfg, deps(w));
    expect(w.messages).toHaveLength(1);
    w.now = start + 80_000 + BALANCE_REPEAT_MS;
    await runWatch(cfg, deps(w));
    expect(w.messages).toHaveLength(2);
  });
});
