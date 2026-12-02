// Adversary R37. Plan 6.2 "Report back" + the brief's bound on state: a market object must not grow without bound.
// Every outcome the settler delivers is remembered for good in `outcomes_seen` (src/outcome.ts applyOutcome: "one row per
// settlement is kept for good"). But the settler sends an outcome for every HOLD too (src/settle.ts hold() -> finish()
// -> outbox), and a held match goes straight back to the book and is proposed again on the market's next tick (10 s).
// Under any multi-day hold the plan itself describes (exchange paused, wallet short, daily cap reached) one market
// therefore adds about 8,640 never-pruned rows a day. A retry only ever repeats an id the outbox sent a moment ago, so
// ids from long ago are never needed again.
//
// The test delivers one outcome an hour for 125 days (ids rising as the settler's outbox ids do) and asks that the
// table does not keep them all. Any retention (a time window, or a high-water mark per epoch) passes.
import { beforeEach, describe, expect, it } from 'vitest';
import { fresh, type Harness } from './harness';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adversary R37: outcomes_seen does not grow with every outcome ever delivered', () => {
  it('keeps far fewer than 3,000 ids after 3,000 hourly outcomes', async () => {
    const epoch = 'ab'.repeat(16);
    for (let n = 1; n <= 3_000; n++) {
      h.w.nowMs += 3_600_000;
      const res = await h.call('POST', '/outcome', { body: { id: `${epoch}-${n}`, release: [] } });
      expect(res.status).toBe(200);
    }
    const [{ n: kept }] = await h.sql<{ n: number }>('SELECT COUNT(*) AS n FROM outcomes_seen');
    expect(Number(kept)).toBeLessThan(1_000);
  }, 120_000);
});
