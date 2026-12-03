// Adversary pass 10. The watch (or its RPC) is down for more than 6 hours; during that time a booking slot is missed.
// When the watch runs again, slotsToJudge only looks back SLOT_LOOKBACK_S (6 h) from now, so the missed slot is never
// judged and never said. Rule broken: a missed slot must be said, including after long watch outages (owner goals: "a
// missed slot (including after long Telegram or watch outages)"); the watch has read every round (its history scan is
// complete) so it can prove the slot had none.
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

describe('adversary 10: a slot missed while the watch was down is still said', () => {
  it('says a slot whose deadline passed 7 hours before the first run after an outage', async () => {
    // The watch is looking from S - 3 h.
    at(S - 3 * 3600);
    await run();
    // Slots S, S+1, S+2, S+3 (every INTERVAL). S+1 is skipped by the scheduler; the others are booked (terminal rounds).
    const M = S + INTERVAL;
    w.rounds = [S, S + 2 * INTERVAL, S + 3 * INTERVAL, S + 4 * INTERVAL].map((start) => ({ start, status: STATUS.Settled, up: 1n, down: 1n }));
    // The watch (or the RPC) is down; it runs again 7 hours after M's booking deadline.
    at(M - MIN_LEAD_S + 7 * 3600);
    w.messages.length = 0;
    await run();
    expect(w.messages.filter((m) => m.includes(`slot ${iso(M)}`))).not.toEqual([]);
  });

  it('control: the same outage of 5 hours says the slot, so only the 6 hour look-back hides the longer one', async () => {
    at(S - 3 * 3600);
    await run();
    const M = S + INTERVAL;
    w.rounds = [S, S + 2 * INTERVAL, S + 3 * INTERVAL, S + 4 * INTERVAL].map((start) => ({ start, status: STATUS.Settled, up: 1n, down: 1n }));
    at(M - MIN_LEAD_S + 5 * 3600);
    w.messages.length = 0;
    await run();
    expect(w.messages.filter((m) => m.includes(`slot ${iso(M)}`))).not.toEqual([]);
  });
});
