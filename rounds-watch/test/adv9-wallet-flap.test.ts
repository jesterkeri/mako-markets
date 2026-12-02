// Adversary pass 9. A wallet alert is stamped at delivery and removed the first run the balance reads at or above its
// threshold, so the next read below it is "first seen" again and is said at once. One run served by a lagging node (a
// stale, higher balance) is enough: a wallet that never left its low state is said twice in ten minutes, and again every
// time the nodes disagree. Rule broken: "a wallet more often than every 6 hours from its last delivery" (owner decision
// 2026-11-28: repeat at most every 6 hours while it stays below). The existing test that a real top-up followed by a fall
// is said again stays true: it is a top-up held for hours, not one stale read.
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

describe('adversary 9: one stale high balance read does not restart the 6-hour wallet clock', () => {
  it('says a wallet that stays low once in the first 6 hours, although one run read it high', async () => {
    w.extras.balances[HOUSE1.toLowerCase()] = MON; // threshold 1.5, really low all along
    await run();
    expect(w.messages).toHaveLength(1);
    // a lagging node answers an old block for one run
    w.extras.balances[HOUSE1.toLowerCase()] = 50n * MON;
    w.now += 300_000;
    await run();
    // the nodes agree again: the wallet is still low
    w.extras.balances[HOUSE1.toLowerCase()] = MON;
    w.now += 300_000;
    await run();
    w.now += 300_000;
    await run();
    expect(w.messages.filter((m) => m.includes('house-1'))).toHaveLength(1);
  });
});
