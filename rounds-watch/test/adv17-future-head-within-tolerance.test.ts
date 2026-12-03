// Adversary pass 17. A node stamps its head block 14 minutes AHEAD of the Worker's clock: inside HEAD_STALE_S (15 min), so
// pass 16's bound lets it through. The "unsettled 30 minutes after close" judgement (src/run.ts, the `headS - r.closeTime`
// test) uses only the head block's time, so a round that closed 20 minutes ago by the Worker's clock is said to be
// "UNSETTLED 34 min after close", up to 15 minutes before the spec's threshold, and is then marked said and never repeated.
// Spec: "a two-sided round unsettled 30 min after close ... said once"; goal: "an alert ... said too early", under a
// "future-stamped" node. The slot judgement already requires BOTH clocks (src/extras.ts slotsToJudge: `<= nowS` and
// `< headS`); the unsettled one does not.
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, MON, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
  w.meta.slotSince = 4_000_000_000; // no slot is judged here
});

const nowS = () => Math.floor(w.now / 1000);

describe('adversary 17: a head block 14 minutes ahead must not make an unsettled alert early', () => {
  it('control: an honest node, round closed 20 minutes ago, says nothing', async () => {
    const close = nowS() - 1200;
    w.rounds.push({ start: close - 900, open: close - 900 - 3600, status: 1, up: MON, down: MON });
    await runWatch(cfg, deps(w));
    expect(w.messages.filter((m) => m.includes('UNSETTLED'))).toEqual([]);
  });

  it('says nothing about a round that closed 20 minutes ago by the Worker clock when the head is stamped 14 minutes ahead', async () => {
    const close = nowS() - 1200;
    w.rounds.push({ start: close - 900, open: close - 900 - 3600, status: 1, up: MON, down: MON });
    w.headLagS = -840; // head time = Worker clock + 14 min, inside the 15 minute tolerance
    const o = await runWatch(cfg, deps(w));

    expect(
      w.messages.filter((m) => m.includes('UNSETTLED')),
      'the watch said a round closed 20 minutes ago (Worker clock) was unsettled 34 minutes after close',
    ).toEqual([]);
    expect(o.conditions, 'no round is yet in an alert condition').toEqual([]);
  });

  it('still says it once the round is 31 minutes past close by the Worker clock too (the fix must not suppress it)', async () => {
    const close = nowS() - 1860;
    w.rounds.push({ start: close - 900, open: close - 900 - 3600, status: 1, up: MON, down: MON });
    w.headLagS = -840;
    await runWatch(cfg, deps(w));
    expect(w.messages.filter((m) => m.includes('UNSETTLED')).length).toBe(1);
  });
});
