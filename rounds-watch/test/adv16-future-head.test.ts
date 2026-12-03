// Adversary pass 16. One node behind the load balancer answers with a head block stamped a day AHEAD of the Worker's clock (a
// mis-set or fast node). Pass 14 made a head more than 15 minutes BEHIND the clock an RPC failure; a head far ahead is not
// bounded at all, and the "unsettled 30 minutes after close" judgement uses only the head block's time. A healthy round
// that closed 5 minutes ago is therefore reported "UNSETTLED 1445 min after close", sent to Telegram and to /fail, after
// which it is "said" and never said again when it really is unsettled.
// Spec: "a two-sided round unsettled 30 min after close ... said once", "A run that cannot see the chain's current state
// sends no ping", and the goal "an alert ... said too early", under faults "a lagging, stuck or load-balanced node
// (different requests answered by different nodes)" and "a timestamp in the future". The slot judgement already guards
// against this with the Worker's clock (src/extras.ts slotsToJudge); the unsettled one does not.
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

describe('adversary 16: a head block far ahead of the Worker clock must not trigger an unsettled alert', () => {
  it('control: an honest node, round closed 5 minutes ago, says nothing', async () => {
    const close = nowS() - 300;
    w.rounds.push({ start: close - 900, open: close - 900 - 3600, status: 1, up: MON, down: MON });
    await runWatch(cfg, deps(w));
    expect(w.messages.filter((m) => m.includes('UNSETTLED'))).toEqual([]);
  });

  it('says nothing about a round that closed 5 minutes ago when the node stamps its head a day ahead', async () => {
    const close = nowS() - 300;
    w.rounds.push({ start: close - 900, open: close - 900 - 3600, status: 1, up: MON, down: MON });
    w.headLagS = -86_400; // the node's head time is a day in the future
    const o = await runWatch(cfg, deps(w));

    expect(
      w.messages.filter((m) => m.includes('UNSETTLED')),
      'the watch said a 5-minute-old round was unsettled 1445 minutes after close',
    ).toEqual([]);
    expect(o.conditions, 'no round is in an alert condition').toEqual([]);
    expect(w.pings.filter((p) => p.kind === 'fail'), 'a /fail was pinged for it').toEqual([]);
  });
});
