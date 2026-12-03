// Adversary R46: a settler whose hand-off answers keep getting lost (a runtime error page, a cut body) while its
// /held list reads fine makes the market mark a pair, wait STALE_MARK_MS, release it (alert 'stale_mark_released'),
// propose it again, and so on. Each cycle writes one more alert row. The alerts table keeps 200 rows, so a few hours
// of this push out an earlier 'market_stopped' (R35, R43: one row per code per UTC day for a fault a tick meets again).
import { beforeEach, describe, expect, it } from 'vitest';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adversary R46: stale_mark_released is not one row per cycle', () => {
  it('250 lost-answer cycles leave market_stopped in the alerts table and at most a few stale_mark_released rows', async () => {
    // a stop that a person has not yet looked at: an important alert
    const stop = await h.call('POST', '/outcome', { body: { id: `${'a'.repeat(32)}-1`, release: [], stopMarket: 'an unrecognised revert (none)' } });
    expect(stop.status).toBe(200);
    expect((await h.call('POST', '/restart')).status).toBe(200);

    // the settler's answer is always lost (as an unreadable answer is), its /held list reads and holds nothing
    h.deps.settle = async () => {
      throw new Error('hand-off answer unreadable');
    };
    for (const n of ['directMakerSell', 'directTakerBuy']) {
      const v = vec(n);
      fund(h.w, v.order, 900_000_000n);
      await h.place(v);
    }

    for (let i = 0; i < 250; i++) {
      h.w.nowMs += 130_000; // past STALE_MARK_MS (120 s) each time
      await h.tick();
    }
    const codes = (await h.alerts()).map((a) => a.code);
    const released = codes.filter((c) => c === 'stale_mark_released').length;
    expect({ stopKept: codes.includes('market_stopped'), released: released <= 3 }).toEqual({ stopKept: true, released: true });
  });
});
