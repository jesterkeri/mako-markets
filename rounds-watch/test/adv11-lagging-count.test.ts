// Adversary pass 11. One run is served by a lagging node: its roundCount and roundOf do not yet show the round that was
// booked for slot S (booked a few minutes before S's booking deadline, the scheduler's last chance is 3 minutes before
// it). Telegram works. The watch judges S in that one run, finds no round starting at S, and says "Rounds slot ... has NO
// round". The round exists; the next run reads it.
// Spec (brief): "A booked slot must never be said missing", under faults including "a lagging node". adv9-pending-known
// only covers the case where Telegram refused that run; with a working Telegram the wrong line is delivered and said once.
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import { SLOT_GRACE_S } from '../src/extras';
import { MIN_LEAD_S } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL, type World } from './world';

let w: World;
const run = () => runWatch(cfg, deps(w));
const at = (s: number) => (w.now = s * 1000);
const iso = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');
const S = 248_547 * INTERVAL;
const deadline = S - MIN_LEAD_S;
const booked = { start: S, status: STATUS.Active, up: 1n, down: 1n } as const;

beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
});

describe('adversary 11: a slot whose round exists is never said missing, even when one run reads from a lagging node', () => {
  it('control: a healthy node reading the booked round says nothing about slot S', async () => {
    at(S - 3600);
    await run();
    w.rounds = [booked];
    at(deadline + SLOT_GRACE_S);
    await run();
    expect(w.messages.filter((m) => m.includes(`slot ${iso(S)}`))).toEqual([]);
  });

  it('says nothing when the only run that judged slot S read a roundCount that left out its round', async () => {
    at(S - 3600);
    await run(); // the watch is looking
    // The chain has the booking (it is in the contract), but this run's node answers from a few minutes ago: no rounds.
    // (Harness fidelity, disclosed: a lagging node also answers its older block's time, 10 minutes back.)
    w.rounds = [];
    w.headLagS = 600;
    at(deadline + SLOT_GRACE_S);
    await run();
    // The node has caught up: the round for S is there, as it always was.
    w.headLagS = 0;
    w.rounds = [booked];
    at(deadline + SLOT_GRACE_S + 300);
    await run();
    at(deadline + SLOT_GRACE_S + 600);
    await run();
    expect(w.messages.filter((m) => m.includes(`slot ${iso(S)}`)), 'slot S has a round starting at it, so no run may say it has NO round').toEqual([]);
  });
});
