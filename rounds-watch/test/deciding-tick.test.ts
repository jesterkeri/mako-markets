// decidingTick (adversary pass 5 fix): the scheduler run that decided a slot. A run that finds its earlier send mined
// only clears it (rounds-scheduler/src/index.ts), so a booking cleared at the slot's last chance moves the decision to
// the run that sent it.
import { describe, expect, it } from 'vitest';
import { decidingTick, lastChance, SCHEDULER_PERIOD_S } from '../src/extras';

const P = SCHEDULER_PERIOD_S;
const S = 248_546 * 7200;
const L = lastChance(S);

describe('decidingTick', () => {
  it('no booking near the last chance: the last chance itself', () => {
    expect(decidingTick(S, [])).toBe(L);
    expect(decidingTick(S, [L - 3 * P + 2, L + 2])).toBe(L); // cleared at L - 2P, or sent at L itself (that run planned)
  });
  it('a booking sent in the run before the last chance (mined in that period): the run that sent it', () => {
    expect(decidingTick(S, [L - P + 2])).toBe(L - P);
  });
  it('a booking mined exactly on a period boundary is the run of that boundary, not a clear', () => {
    expect(decidingTick(S, [L - P])).toBe(L);
  });
  it('the run that sent it was itself never a clear run, so one step back is the end (no chain from a send run)', () => {
    // sent at L - P (cleared at L); another booking sent at L - 2P would have been cleared at L - P, which planned, so
    // that cannot happen with one booking per run; the step stops at the first send run
    expect(decidingTick(S, [L - P + 2, L - 3 * P + 2])).toBe(L - P);
  });
});
