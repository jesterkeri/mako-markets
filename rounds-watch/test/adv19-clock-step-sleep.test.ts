// Adversary pass 19. rpcBatch spaces the calls of one run by CALL_SPACING_MS: before each call it sleeps
// `last + CALL_SPACING_MS - net.now()` if the previous call started less than that ago. The sleep is not capped and
// ignores the run deadline. If the Worker clock steps BACK between two calls of one run (an NTP step, a host with a bad
// clock), `last` lies in the future and the run sleeps for the size of the step: here one hour, in a run whose deadline is
// 120 s. The run then overshoots its deadline (the fetch timeouts and the delivery reserve are all computed from the same
// clock, so nothing cuts it short), and its lease (240 s) lapses before the commit.
// Spec: "A run stays within its 120 s deadline ... keeping time and requests for the deliveries", under the fault "clock steps".
// The obvious fix (cap the spacing sleep at CALL_SPACING_MS, or at the time left before the deadline) makes it pass.
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_REQUESTS } from '../src/constants';
import { makeNet } from '../src/net';
import { CALL_SPACING_MS } from '../src/rpc';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, makeFetch, MON, RPC, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
  w.meta.slotSince = 4_000_000_000; // no slot is judged here
});

describe('adversary 19: a clock step back must not make the call-spacing sleep outlast the run', () => {
  it('never sleeps longer than the call spacing, even when the clock stepped back an hour after the head read', async () => {
    const sleeps: number[] = [];
    const base = makeFetch(w);
    let rpcCalls = 0;
    const fetchStepping = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await base(input, init);
      // the clock steps back an hour right after the first RPC answer (the head read)
      if (String(input).startsWith(RPC) && ++rpcCalls === 1) w.now -= 3_600_000;
      return res;
    }) as typeof fetch;
    w.rounds.push({ start: Math.floor(w.now / 1000) - 5000, status: 3, up: MON, down: MON });
    const d = deps(w);
    d.net = makeNet(fetchStepping, () => w.now, async (ms) => void sleeps.push(ms), w.now + 120_000, MAX_REQUESTS);
    await runWatch(cfg, d);

    expect(rpcCalls, 'the run made its RPC reads').toBeGreaterThan(1);
    expect(
      Math.max(0, ...sleeps),
      `a call-spacing sleep of ${Math.max(0, ...sleeps)} ms was requested in a run with a 120 s deadline`,
    ).toBeLessThanOrEqual(CALL_SPACING_MS);
  });
});
