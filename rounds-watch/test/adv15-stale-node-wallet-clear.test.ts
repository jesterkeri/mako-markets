// Adversary pass 15. A wallet alert is delivered while the wallet is really low. The node then gets stuck on a replica
// whose head block is 6 h old (its state AND its time are old, from before the wallet was drained). Pass 14 made the head
// read refuse such a node ("head-stale": rpc-error, no ping), but the run still reads the wallet balances from that same
// node (walletsOnFail) and acts on them: each answer is the old, high balance, so after 15 minutes of them the alert is
// ended ("a top-up held for 15 minutes"). When the node recovers the wallet is still low and is said again within 6 hours
// of the last delivery.
// Spec: "a bot wallet ... below 3 days of its measured burn is said when first seen and again no sooner than 6 hours after
// the last delivered alert while it stays below; it ends only once every read for 15 minutes shows it at or above its
// threshold." and the goal "a top-up ending an alert early, a wallet repeated within 6 hours of its last delivery" under
// "a lagging, stuck ... node". A balance read from a node the run itself has just refused as stale is not a read of the
// wallet now: it must neither clear nor alert.
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, HOUSE1, MON, type World } from './world';

let w: World;
const run = () => runWatch(cfg, deps(w));
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
  w.meta.slotSince = 4_000_000_000; // no slot is judged here
});

describe('adversary 15: balances from a node the run refused as stale must not end a wallet alert', () => {
  it('says a wallet that stays low once in 6 hours, although a stuck replica answered its old high balance for 30 minutes', async () => {
    // house-1 threshold is 1.5 MON; really 1 MON, so it is said once
    w.extras.balances[HOUSE1.toLowerCase()] = MON;
    await run();
    expect(w.messages.filter((m) => m.includes('house-1'))).toHaveLength(1);

    // the node gets stuck on a replica 6 h behind: head time old, balance the old, pre-drain 50 MON
    w.headLagS = 6 * 3600;
    w.extras.balances[HOUSE1.toLowerCase()] = 50n * MON;
    for (let i = 0; i < 6; i++) {
      w.now += 300_000;
      await run();
    }

    // the node recovers; the wallet never stopped being low
    w.headLagS = 0;
    w.extras.balances[HOUSE1.toLowerCase()] = MON;
    w.now += 300_000;
    await run();
    w.now += 300_000;
    await run();

    expect(w.messages.filter((m) => m.includes('house-1')), 'the wallet was repeated 35 minutes after its last delivery').toHaveLength(1);
  });
});
