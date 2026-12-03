// Adversary pass 9. A missed-slot alert says "At <time> this watch read: house ..., N of M rounds were active". The time
// is the run's START, but the house and cap are read by the last request of the run, after the head and round reads.
// With a slow RPC the stated time precedes the read by that long. Rule broken: "states only facts this run read with the
// time it read them".
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_REQUESTS } from '../src/constants';
import { SLOT_GRACE_S } from '../src/extras';
import { makeNet } from '../src/net';
import { runWatch } from '../src/run';
import { MIN_LEAD_S } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL, makeFetch, type World } from './world';

let w: World;
const S = 248_547 * INTERVAL;
const deadline = S - MIN_LEAD_S;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
});

describe('adversary 9: the time in a missed-slot alert is the time of the read', () => {
  it('names a time no earlier than the house read, when each RPC answer takes 8 s', async () => {
    w.now = (S - 3600) * 1000;
    await runWatch(cfg, deps(w));
    w.now = (deadline + SLOT_GRACE_S) * 1000;
    const chain = makeFetch(w);
    let rpcCalls = 0;
    let extrasReadAtMs = 0;
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const isRpc = String(input).startsWith('https://rpc.test');
      if (isRpc) {
        rpcCalls++;
        // head (1 call since pass 11), rounds (none: no rounds exist), then the one Multicall3 request that reads balances and houses
        if (rpcCalls === 2) extrasReadAtMs = w.now;
      }
      const res = await chain(input, init);
      if (isRpc) w.now += 8_000;
      return res;
    }) as typeof fetch;
    const net = makeNet(fetchFn, () => w.now, async () => {}, w.now + 120_000, MAX_REQUESTS);
    await runWatch(cfg, { ...deps(w), net });
    const msg = w.messages.find((m) => m.includes('has NO round'))!;
    expect(msg).toBeDefined();
    const stated = /At (\S+Z) this watch read/.exec(msg)![1];
    expect(extrasReadAtMs).toBeGreaterThan(0);
    // the house read happened 16 s after the run started; the alert must not claim an earlier time than the read
    expect(Date.parse(stated)).toBeGreaterThanOrEqual(Math.floor(extrasReadAtMs / 1000) * 1000);
  });
});
