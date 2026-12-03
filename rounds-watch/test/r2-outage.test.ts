// Adversary pass 10 fixes (owner 2026-12-02: say every missed slot after an outage). Slots are judged from a cursor, not
// a 6-hour window, so the start times of rounds read before an outage must be kept back to that cursor: pruning them at
// 2 days would call a booked slot missing after a longer outage.
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import { MIN_LEAD_S } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL, type World } from './world';

let w: World;
const run = () => runWatch(cfg, deps(w));
const at = (s: number) => (w.now = s * 1000);
const iso = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');
const S = 248_547 * INTERVAL;

beforeEach(() => {
  w = freshWorld();
});

describe('a round read before a long watch outage still covers its slot', () => {
  it('3-day outage: the booked slot is not said, the missed one is', async () => {
    // Both rounds are booked and read before the outage; their slots' deadlines pass during it.
    w.rounds = [S, S + 2 * INTERVAL].map((start) => ({ start, status: STATUS.Settled, up: 1n, down: 1n }));
    at(S - 3 * 3600);
    await run();
    expect(w.meta.starts).toEqual([S, S + 2 * INTERVAL]);
    at(S + 2 * INTERVAL - MIN_LEAD_S + 3 * 86_400);
    w.messages.length = 0;
    for (let k = 0; k < 10; k++) {
      await run();
      w.now += 300_000;
    }
    const text = w.messages.join('\n');
    expect(text).not.toContain(`slot ${iso(S)} `);
    expect(text).not.toContain(`slot ${iso(S + 2 * INTERVAL)} `);
    expect(text).toContain(`slot ${iso(S + INTERVAL)} `);
  });

  it('once judged, old start times are pruned again', async () => {
    w.rounds = [{ start: S, status: STATUS.Settled, up: 1n, down: 1n }];
    at(S - 3 * 3600);
    await run();
    at(S + 5 * 86_400);
    for (let k = 0; k < 10; k++) {
      await run();
      w.now += 300_000;
    }
    expect(w.meta.slotPending).toEqual([]);
    expect(w.meta.starts).toEqual([]);
  });
});
