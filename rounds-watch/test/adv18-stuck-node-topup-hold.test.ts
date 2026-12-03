// Adversary pass 18. The 15-minute top-up hold is counted on the WORKER clock, but a run accepts a balance read from a node
// whose head block is up to 15 minutes old. A node that freezes right after one genuine read keeps answering that read's
// state: its head ages 5, 10, 15 minutes (never over the 15-minute limit), every read still shows the wallet at or above its
// threshold, and the hold completes although the chain showed the wallet high for about a minute. The alert ends, the wallet
// (really low again) is said again 26 minutes after its last delivery.
// Fake: a versioned chain (the keeper wallet is above its threshold only from 300 s to 361 s, below it otherwise); the stuck
// node answers the state AND the time of the block it froze at (360 s), as a lagging node does.
// Spec: "a bot wallet ... below 3 days of its measured burn is said ... again no sooner than 6 hours after the last delivered
// alert while it stays below; it ends only once every read for 15 minutes shows it at or above its threshold" and the goal
// "a top-up ending an alert early, a wallet repeated within 6 hours of its last delivery" under "a lagging, stuck ... node".
// The obvious fix (count the hold in the reads' own block time, so a frozen block never accrues time) makes it pass.
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, INTERVAL, MON, type World } from './world';

const T0 = 248_000 * INTERVAL + 1000; // mid-slot, no slot deadline within this test
const KEEPER = cfg.wallets[0].address.toLowerCase(); // threshold 3 MON
let w: World;
beforeEach(() => {
  w = freshWorld();
  w.meta.slotSince = T0 - 1000;
});

/// One run at `t` seconds after T0, the node's head frozen at `blockT` seconds after T0, the balance as of that block.
async function runAt(t: number, blockT: number) {
  w.now = (T0 + t) * 1000;
  w.headLagS = t - blockT;
  const high = blockT >= 300 && blockT < 361;
  w.extras.balances[KEEPER] = high ? 10n * MON : MON;
  return runWatch(cfg, deps(w));
}

describe('adversary 18: a frozen node must not complete the 15-minute top-up hold', () => {
  it('says the keeper wallet once, although a node stuck at the one high block answered for 15 minutes', async () => {
    await runAt(0, 0); // really low: said
    expect(w.messages.filter((m) => m.includes('Wallet keeper'))).toHaveLength(1);

    await runAt(360, 360); // a fresh read: high (the top-up is 60 s old and is spent a second later)
    for (const t of [660, 960, 1260]) await runAt(t, 360); // the node froze at block 360: head age 300, 600, 900 s (not over 900)
    await runAt(1560, 1560); // the node recovered: the wallet is, and since 361 s has been, low

    expect(
      w.messages.filter((m) => m.includes('Wallet keeper')),
      'the keeper wallet was said again 26 minutes after its last delivery, though the chain showed it above its threshold for one minute',
    ).toHaveLength(1);
  });
});
