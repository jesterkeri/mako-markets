// Adversary pass 12 fix, the line's wording: a round read at a block 40 min after close, from a node 10 minutes behind
// the Worker's clock, is said "UNSETTLED 40 min after close", the time the watch actually read it, in both the Telegram
// line and the condition. Control: a node at the Worker's clock says 50.
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, type World } from './world';

let w: World;
const START = 1_789_000_800;
const CLOSE = START + 900; // DURATION in the fake chain is 900 s

beforeEach(() => {
  w = freshWorld();
  w.rounds = [{ start: START, status: STATUS.Active, up: 1n, down: 1n }];
  w.now = (CLOSE + 50 * 60) * 1000;
});

describe('r4: the unsettled minutes come from the block the round was read at', () => {
  it('a node 10 minutes behind: 40 min in the line and the condition', async () => {
    w.headLagS = 10 * 60;
    const out = await runWatch(cfg, deps(w));
    expect(out.conditions).toEqual(['round 1 unsettled 40 min after close']);
    const line = w.messages.find((m) => m.includes('UNSETTLED'));
    expect(line).toContain('UNSETTLED 40 min after close');
  });

  it('control: a node at the Worker clock says 50', async () => {
    const out = await runWatch(cfg, deps(w));
    expect(out.conditions).toEqual(['round 1 unsettled 50 min after close']);
    expect(w.messages.find((m) => m.includes('UNSETTLED'))).toContain('UNSETTLED 50 min after close');
  });
});
