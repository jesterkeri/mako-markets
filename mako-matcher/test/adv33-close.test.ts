// Adversary R33: after a market's trading close, no order in it can ever fill (the contract reverts TradingClosed for
// every match), and the plan says such orders are "removed as closed" (plan 6.2 revert table, TradingClosed row). Since
// R32 the matcher never proposes within EXPIRY_MARGIN_S of the close, so it never sees that revert, and nothing else
// removes the orders: the closed market keeps resting orders in its public book feed, and its alarm keeps waking every
// tick, reading the chain, until each order's own expiry (up to 7 days).
import { beforeEach, describe, expect, it } from 'vitest';
import { fresh, fund, type Harness } from './harness';
import { NOW_MS } from './fake';
import { vec } from './vectors';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adversary R33: a closed market does not keep orders on its book', () => {
  it('after the close, a tick removes the market\'s orders and the feed is empty', async () => {
    const closeS = BigInt(Math.floor(NOW_MS / 1000)) + 3600n;
    h.w.markets.set('1', { nOptions: 3, status: 1, tradingClose: closeS, positionCap: 10n ** 12n, feeRate: 0n });
    const ask = vec('directMakerSell');
    fund(h.w, ask.order, 500_000_000n);
    expect((await h.place(ask)).json).toMatchObject({ ok: true, booked: true });

    // the clock passes the close; the order itself is still unexpired (it expires a day later)
    h.w.nowMs = Number(closeS) * 1000 + 5_000;
    await h.tick();

    const feed = (await (await h.call('GET', '/book')).json()) as { levels: unknown[] };
    const rows = await h.sql<{ n: number }>('SELECT COUNT(*) AS n FROM orders');
    expect({ levels: feed.levels.length, rows: rows[0].n }).toEqual({ levels: 0, rows: 0 });
  });
});
