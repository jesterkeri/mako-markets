// Adversary pass 12. A slot's booking deadline is D = S - MIN_LEAD_S. The contract (mako-contracts/src/MakoRoundsV1.sol:432)
// refuses a booking only when `startTime < block.timestamp + MIN_LEAD`, so a block whose timestamp is EXACTLY D still
// accepts the booking for S. Monad blocks come faster than once a second, so several blocks share one timestamp.
// slotsToJudge (src/extras.ts) judges S as soon as `S - MIN_LEAD_S <= headS`: a lagging node whose head block is the
// first block stamped D has not seen a booking mined in the next block, also stamped D, and the watch says "NO round".
// README: "a slot is judged only once that block's time is PAST its booking deadline". Spec: "A booked slot must never
// be said missing."
// Harness fidelity: the fake answers the head's time as now - headLagS, and the state of that older head (no round yet).
// The booking lands in the next block, stamped D too, which the later runs read.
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
const D = S - MIN_LEAD_S;
const booked = { start: S, status: STATUS.Active, up: 1n, down: 1n } as const;

beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
});

describe('adversary 12: a head block stamped exactly at the booking deadline does not prove the slot empty', () => {
  it('control: a head one second past the deadline with no round does say the slot missing', async () => {
    at(S - 3600);
    await run();
    w.rounds = [];
    w.headLagS = SLOT_GRACE_S - 1; // head time D + 1
    at(D + SLOT_GRACE_S);
    await run();
    expect(w.messages.filter((m) => m.includes(`slot ${iso(S)}`))).not.toEqual([]);
  });

  it('says nothing about slot S when the head block is stamped D and the booking lands in the next block, also stamped D', async () => {
    at(S - 3600);
    await run();
    w.rounds = []; // the head block (time D) holds no booking yet
    w.headLagS = SLOT_GRACE_S; // head time = D exactly
    at(D + SLOT_GRACE_S);
    await run();
    // The next block, stamped D, holds the booking: valid by the contract. The node catches up.
    w.headLagS = 0;
    w.rounds = [booked];
    at(D + SLOT_GRACE_S + 300);
    await run();
    at(D + SLOT_GRACE_S + 600);
    await run();
    expect(w.messages.filter((m) => m.includes(`slot ${iso(S)}`)), 'slot S was booked, so no run may say it has NO round').toEqual([]);
  });
});
