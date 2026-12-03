// Adversary pass 21. A missed-slot line says "At <time> this watch read: ...". Since pass 20 the time is the block time of
// the balance-and-house read (`extra.atS`), which readExtras accepts up to 15 minutes (HEAD_STALE_S) AHEAD of the Worker
// clock as well as behind it. A node stamping blocks 14 minutes into the future makes the line claim the watch read the
// chain at a time that has not happened yet by the Worker's clock (the run itself is at w.now).
// Spec: README "Missed Rounds slot": the alert says "what this run read, with its time"; owner 2026-12-02: facts only (what the
// watch read); goal: "a Telegram message that states something the watch did not read". Passes 17 and 20 already cap a
// future-stamped head for the unsettled minutes and the top-up hold at the Worker clock; the slot line is the one place left.
// The obvious fix (print min(extra.atS, Worker time)) makes this pass and keeps the adv20 lagging-node test passing.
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
  w.now = (DEADLINE + 1000) * 1000;
});

const slotLines = () => w.messages.flatMap((m) => m.split('\n\n')).filter((p) => p.includes('has NO round'));

describe('adversary 21: a slot line never gives a read time later than the Worker clock', () => {
  it('control: an honest node', async () => {
    await runWatch(cfg, deps(w));
    expect(slotLines()[0]).toContain(`At ${iso(Math.floor(w.now / 1000))} this watch read`);
  });

  it('a node stamping blocks 14 minutes ahead: the line must not name a time after the run', async () => {
    w.headLagS = -840;
    const nowS = Math.floor(w.now / 1000);
    await runWatch(cfg, deps(w));
    const lines = slotLines();
    expect(lines.length).toBe(1);
    expect(lines[0], `the run is at ${iso(nowS)} but the line says the watch read at ${iso(nowS + 840)}`).not.toContain(`At ${iso(nowS + 840)} this watch read`);
  });
});
