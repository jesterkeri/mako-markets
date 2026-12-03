// Adversary pass 14. The RPC is a stuck replica: every answer is a consistent but 6-hour-old block (head time 6 h behind the
// Worker clock). A two-sided round has really been unsettled for 4 hours, but at the replica's block it has not closed yet,
// so the run sees no condition, delivers nothing, and pings Healthchecks `ok` ("mako-rounds-watch quiet"). The watch never
// compares the head block's time with its own clock, so it cannot tell "nothing is wrong" from "I cannot see". No alert is
// said for as long as the replica is stuck, and the dead-man check stays green.
// Spec: "`/fail` whenever Telegram failed or any round is in an alert condition, `ok` otherwise" and the goal "an `ok`
// ping while something is wrong", under faults including "a lagging or load-balanced node". An unreadable chain "sends no
// ping" (README), and a head this stale is not a read of the chain's present state.
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, MON, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
});

describe('adversary 14: a head block hours behind the Worker clock must not earn an ok ping', () => {
  it('pings no `ok` when the node answers a block 6 h old while a round has been unsettled for 4 h', async () => {
    const nowS = Math.floor(w.now / 1000);
    const close = nowS - 4 * 3600;
    // booked long ago, so the stale block already holds it; Active, both sides funded
    w.rounds.push({ start: close - 900, open: close - 900 - 8 * 3600, status: 1, up: MON, down: MON });
    w.headLagS = 6 * 3600;
    for (const b of Object.keys(w.extras.balances)) delete w.extras.balances[b];

    await runWatch(cfg, deps(w));

    expect(w.messages, 'nothing was said, although the round is 4 h unsettled').toEqual([]);
    expect(
      w.pings.filter((p) => p.kind === 'ok'),
      'the watch pinged ok on a chain view 6 h stale',
    ).toEqual([]);
  });
});
