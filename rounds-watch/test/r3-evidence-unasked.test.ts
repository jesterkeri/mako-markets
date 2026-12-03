// Adversary pass 11 fix: a report check the run had no time or requests left to make is not evidence. The round stays
// due and unsaid, and a later run asks. (Its own test lost its edge once the head read became one request, so this one
// forces the deadline directly.)
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { MAX_REQUESTS } from '../src/constants';
import { makeNet } from '../src/net';
import { runWatch } from '../src/run';
import { cfg, deps, DS, freshWorld, makeFetch, type World } from './world';

let w: World;
const start = 1_789_000_000;
beforeEach(() => {
  w = freshWorld();
  w.meta.slotSince = 4_000_000_000;
  w.now = (start + 900 + 31 * 60) * 1000;
  w.rounds = [1, 2].map(() => ({ start, status: STATUS.Active, up: 1n, down: 1n }));
});

describe('a report check never made is not stored as evidence', () => {
  it('a run out of read time says only the round it checked; the next run checks and says the other', async () => {
    const chain = makeFetch(w);
    const slow = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await chain(input, init);
      if (String(input).startsWith(DS)) w.now += 9_000;
      return res;
    }) as typeof fetch;
    // 40 s to the deadline: reads stop 25 s before it, so the 15 s window takes round 1's two checks and no more
    await runWatch(cfg, { ...deps(w), net: makeNet(slow, () => w.now, async () => {}, w.now + 40_000, MAX_REQUESTS) });
    const first = w.messages.join('\n');
    expect(first).not.toMatch(/unknown \((deadline|budget)\)/);
    expect(first).toContain('Round 1 is UNSETTLED');
    expect(first).not.toContain('Round 2 ');
    w.now += 300_000;
    await runWatch(cfg, deps(w));
    expect(w.messages.slice(1).join('\n')).toContain('Round 2 is UNSETTLED');
    expect(w.messages.join('\n')).not.toMatch(/unknown \((deadline|budget)\)/);
  });
});
