// Adversary pass 20. A missed-slot line says "At <time> this watch read: house 1 held no unfinished round; N of at most M
// rounds were active." The time is the Worker clock after the read (src/run.ts `extraAtS`), but the facts are the state of
// the block the balance-and-house request answered from, which readExtras accepts up to 15 minutes (HEAD_STALE_S) behind the
// Worker clock and which it reports as `extra.atS`. So a node 14 minutes behind makes the line claim a read of the chain at a
// time 14 minutes later than the state it shows.
// Spec (README, Missed Rounds slot): the alert says "what this run read, with its time"; owner 2026-12-02: slot alerts "state
// facts only (what the watch read ...)"; goal: "a Telegram message that states something the watch did not read".
// The obvious fix (print the extras read's block time, extra.atS, as the time) makes this pass.
import { beforeEach, describe, expect, it } from 'vitest';
import { iso } from '../src/extras';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, INTERVAL, type World } from './world';

let w: World;
const SLOT = 248_000 * INTERVAL;
const DEADLINE = SLOT - 600;
beforeEach(() => {
  w = freshWorld();
  w.meta.slotSince = SLOT - 700;
  w.now = (DEADLINE + 1000) * 1000; // 1000 s past the slot's booking deadline
});

const slotLines = () => w.messages.flatMap((m) => m.split('\n\n')).filter((p) => p.includes('has NO round'));

describe('adversary 20: the time a slot line gives for its facts is the time of the block they came from', () => {
  it('control: an honest node, the line names the read time', async () => {
    await runWatch(cfg, deps(w));
    const lines = slotLines();
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain(`At ${iso(Math.floor(w.now / 1000))} this watch read`);
  });

  it('a node 14 minutes behind: the line must not say it read the house at a time later than the block it answered from', async () => {
    w.headLagS = 840; // head and balance/house read both come from a block 14 minutes old (inside the 15 minute tolerance)
    const blockS = Math.floor(w.now / 1000) - 840;
    expect(blockS, 'the block is past the slot deadline, so the slot is judged').toBeGreaterThan(DEADLINE);
    await runWatch(cfg, deps(w));
    const lines = slotLines();
    expect(lines.length).toBe(1);
    expect(
      lines[0],
      `the facts are from the block at ${iso(blockS)}, but the line says they were read at ${iso(Math.floor(w.now / 1000))}`,
    ).toContain(`At ${iso(blockS)} this watch read`);
  });
});
