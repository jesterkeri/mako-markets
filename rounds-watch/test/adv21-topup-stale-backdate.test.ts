// Adversary pass 21. The top-up hold (src/run.ts walletDue) is timed by each read's own block time and starts at the FIRST
// read at or above the threshold after a read below it. Block times are not monotone across runs when nodes are load-balanced:
// a lagging node (up to HEAD_STALE_S = 15 min behind) answers a block OLDER than the block of a read already taken. So a low
// read at block t0 deletes walletHighSince, a stale high read of block t0-540 sets it again at t0-540 (before the low read it
// follows), and one fresh high read 5 minutes later is 19 minutes of block time after it: the alert ends after a single fresh
// high read, with a read below the threshold in between.
// Spec: README "Low wallet balance": "a top-up ends it once every read for 15 minutes shows it at or above the threshold,
// counted in the reads' own block time (one stale read from a lagging node ... is not a top-up)"; owner decision: "a wallet
// top-up ends a low-balance alert only once every read for 15 minutes shows it at or above the threshold".
// Observable wrong behaviour: the next low read is said at once (run 4), 15 minutes after the first alert, instead of waiting
// for the 6 hour repeat. The obvious fix (a read whose block is older than a read already taken neither starts nor extends the
// hold) makes this pass.
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, KEEPER, MON, type World } from './world';

let w: World;
const T0 = 1_800_000_000; // seconds, not near any slot deadline of consequence: no rounds, slots judged from first run
beforeEach(() => {
  w = freshWorld();
  w.meta.slotSince = T0 + 10 * 86_400; // no slot is judged in this test
});

const keeperLines = () => w.messages.flatMap((m) => m.split('\n\n')).filter((p) => p.startsWith('Wallet keeper '));
const low = 1n * MON; // keeper threshold in the test config is 3 MON
const high = 100n * MON;

async function run(atS: number, balance: bigint, lagS = 0) {
  w.now = atS * 1000;
  w.headLagS = lagS;
  w.extras.balances[KEEPER.toLowerCase()] = balance;
  await runWatch(cfg, deps(w));
}

describe('adversary 21: one stale high read does not make a top-up', () => {
  it('control: low, then high reads for under 15 minutes, then low again: not said again within 6 hours', async () => {
    await run(T0, low);
    expect(keeperLines().length).toBe(1);
    await run(T0 + 300, high);
    await run(T0 + 600, high);
    await run(T0 + 900, low);
    expect(keeperLines().length).toBe(1);
  });

  it('low read, a stale (14 minutes behind) high read, one fresh high read, then low: not said again', async () => {
    await run(T0, low); // said once
    expect(keeperLines().length).toBe(1);
    await run(T0 + 300, high, 840); // block time T0 - 540: older than the low read at T0
    await run(T0 + 600, high); // the only fresh high read
    await run(T0 + 900, low); // below again 15 minutes after the first alert, no 15 minutes of high reads in between
    expect(keeperLines().length, 'a second low-wallet line 15 minutes after the first, with no top-up held for 15 minutes').toBe(1);
  });
});
