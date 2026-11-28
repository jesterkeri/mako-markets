// Adversary pass 6: the "active-round cap" by-design claim is judged on the cap as of the alert, not as of the scheduler's last
// chance to book the slot (rounds-scheduler/src/plan.ts planSchedule: the cap is read at the tick; extras.ts explainSkip uses
// x.activeCount of the current run, while the house-busy rule was made history-aware).
//
// Scenario: the slot's house is free and the cap is NOT reached at every run up to and after the scheduler's last chance
// (S - 900), so a healthy scheduler books the slot. It did not (a broken scheduler). Other creators then fill the cap before the
// watch judges the slot (S - 540). The alert must not tell the owner this is the scheduler's by-design cap skip.
import { describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, INTERVAL } from './world';

const S = 248_001 * INTERVAL; // odd slot index: house 2

describe('adversary 6: cap claim judged at the scheduler last chance', () => {
  it('a cap reached only after the last chance is not a by-design skip of that slot', async () => {
    const w = freshWorld();
    w.meta.slotSince = S - 1200;
    w.extras.maxActive = 10n;
    for (let t = S - 1140; t <= S - 540; t += 300) {
      w.now = t * 1000;
      w.extras.activeCount = t < S - 600 ? 3n : 10n; // cap filled between the last chance (S - 900) and the judgement
      await runWatch(cfg, deps(w));
    }
    const said = w.messages.join('\n');
    expect(said).toContain('Rounds slot');
    expect(said).not.toContain("MATCHES the scheduler's by-design cap skip");
  });

  it('a cap that was reached at the last chance and freed before the judgement is not called a scheduler fault', async () => {
    const w = freshWorld();
    w.meta.slotSince = S - 1200;
    w.extras.maxActive = 10n;
    for (let t = S - 1140; t <= S - 540; t += 300) {
      w.now = t * 1000;
      w.extras.activeCount = t < S - 600 ? 10n : 9n; // full at the last chance (S - 900), one round finished by the judgement
      await runWatch(cfg, deps(w));
    }
    const said = w.messages.join('\n');
    expect(said).toContain('Rounds slot');
    expect(said).not.toContain('does NOT match');
  });

  it('control: a cap that was reached at the last chance is a by-design skip', async () => {
    const w = freshWorld();
    w.meta.slotSince = S - 1200;
    w.extras.maxActive = 10n;
    for (let t = S - 1140; t <= S - 540; t += 300) {
      w.now = t * 1000;
      w.extras.activeCount = 10n;
      await runWatch(cfg, deps(w));
    }
    expect(w.messages.join('\n')).toContain("MATCHES the scheduler's by-design cap skip");
  });
});
