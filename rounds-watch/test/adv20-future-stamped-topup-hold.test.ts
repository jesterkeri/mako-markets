// Adversary pass 20. A node stamps its head block 14 minutes AHEAD of the Worker's clock: inside HEAD_STALE_S (15 min), so
// readExtras accepts it. The top-up hold (src/run.ts walletDue) is timed purely in the reads' block time
// (`extra.atS * 1000`), so two reads that are only 5 real minutes apart, the second one from the future-stamped node, are
// 19 "block minutes" apart and END the low-wallet alert. A later fall is then said again at once, 15 minutes after the first
// alert instead of 6 hours after it.
// Spec (README, Low wallet balance): "a top-up ends it once every read for 15 minutes shows it at or above the threshold".
// Five real minutes of reads are not 15 minutes of reads. Same class as pass 17 (an unsettled alert said early on a head
// stamped ahead), which fixed it for the unsettled judgement with min(block time, Worker clock); the wallet hold has no such bound.
// The obvious fix (measure the hold with min(block time, Worker clock), or cap each read's contribution at the Worker clock)
// makes this pass.
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, KEEPER, MON, type World } from './world';

let w: World;
const T0 = 1_789_000_000_000;
beforeEach(() => {
  w = freshWorld();
  w.meta.slotSince = 4_000_000_000; // no slot is judged here
});

const keeper = KEEPER.toLowerCase();
const keeperLines = () => w.messages.filter((m) => m.includes('Wallet keeper '));

async function runAt(minutes: number, balance: bigint, headLagS = 0) {
  w.now = T0 + minutes * 60_000;
  w.headLagS = headLagS;
  w.extras.balances[keeper] = balance;
  await runWatch(cfg, deps(w));
}

describe('adversary 20: a head stamped ahead must not shorten the 15 minute top-up hold', () => {
  it('control: honest nodes, reads at +5 and +10 minutes at or above the threshold, a fall at +15 is NOT said again', async () => {
    await runAt(0, MON); // below 3 MON: said
    expect(keeperLines().length).toBe(1);
    await runAt(5, 10n * MON); // topped up
    await runAt(10, 10n * MON);
    await runAt(15, MON); // falls again, 15 minutes after the first alert
    expect(keeperLines().length, 'the alert was never ended, so this is not a new fall').toBe(1);
  });

  it('a read from a head stamped 14 minutes ahead at +10 minutes does not end the alert (only 5 real minutes since the first high read)', async () => {
    await runAt(0, MON);
    expect(keeperLines().length).toBe(1);
    await runAt(5, 10n * MON); // first high read, honest node
    await runAt(10, 10n * MON, -840); // second high read, node stamped 14 min ahead: 19 block minutes after the first
    await runAt(15, MON); // falls again, honest node
    expect(
      keeperLines().length,
      'the 15 minute hold was satisfied by 5 real minutes of reads, so the alert ended and the next fall was said 15 minutes after the first',
    ).toBe(1);
  });
});
