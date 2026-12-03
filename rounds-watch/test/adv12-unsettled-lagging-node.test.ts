// Adversary pass 12. A lagging node answers an older block's state AND its older time. The watch pins every round read to
// that block and (pass 11) judges slots only up to its time, but the "unsettled 30 min after close" test still uses the
// Worker's wall clock: a node 12 minutes behind shows a round Active at block time close + 19 min, the watch says
// "UNSETTLED 31 min after close", and a /fail ping goes out, although at the time the watch actually read the round was
// 19 minutes past close and the keeper settled it at close + 20 min, inside the allowance.
// Spec: "a two-sided round unsettled 30 min after close ... said once"; "a round line that claims something the watch did
// not read" (it read the round unsettled at close + 19 min, not at close + 31).
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, type World } from './world';

let w: World;
const run = () => runWatch(cfg, deps(w));
const START = 1_789_000_800;
const CLOSE = START + 900; // DURATION in the fake chain is 900 s
const active = { start: START, status: STATUS.Active, up: 1n, down: 1n } as const;

beforeEach(() => {
  w = freshWorld();
  w.rounds = [active];
});

describe('adversary 12: an unsettled alert is judged at the time of the block the round was read at', () => {
  it('control: a healthy node reading the round still Active 31 min after close says UNSETTLED', async () => {
    w.now = (CLOSE + 31 * 60) * 1000;
    const out = await run();
    expect(out.conditions).toHaveLength(1);
    expect(w.messages.filter((m) => m.includes('UNSETTLED'))).toHaveLength(1);
  });

  it('says nothing when the node is 12 minutes behind and its block, 19 min after close, shows the round Active', async () => {
    w.now = (CLOSE + 31 * 60) * 1000;
    w.headLagS = 12 * 60; // head block time = close + 19 min; the state it answers is the round still Active
    const out = await run();
    expect(w.messages.filter((m) => m.includes('UNSETTLED')), 'at block time close + 19 min the round is not yet 30 min past close').toEqual([]);
    expect(out.conditions).toEqual([]);
    expect(w.pings.filter((p) => p.kind === 'fail')).toEqual([]);
  });
});
