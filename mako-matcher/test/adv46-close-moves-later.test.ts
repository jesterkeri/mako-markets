// Adversary R46: the market object's stored trading close "only ever moves earlier (a lagging node shows the old,
// later one)" (market.ts sweepCancels, R45). Intake writes the close it read unconditionally, so an intake answered by a
// lagging node moves the stored close back to the old, later value after the cancel sweep had lowered it to the
// admin's closeEarly time. Until the next sweep every proposal carries the stale close, and the matcher's and the
// settler's margin checks before the close pass for a call that lands after it (TradingClosed, paid by the operator).
import { beforeEach, describe, expect, it } from 'vitest';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';
import { NOW_MS } from './fake';

const NOW_S = Math.floor(NOW_MS / 1000);
let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adversary R46: intake must not raise the stored trading close', () => {
  it('a lagging intake after closeEarly was swept leaves the stored close at the earlier value', async () => {
    const OLD = h.w.markets.get('1')!.tradingClose; // 4,000,000,000
    const ask = vec('directMakerSell');
    fund(h.w, ask.order, 500_000_000n);
    expect((await h.place(ask)).status).toBe(200);

    // closeEarly: the contract lowers the close to now + 60 s (still open for new orders), and a tick sweeps it
    const EARLY = BigInt(NOW_S + 60);
    h.w.markets.get('1')!.tradingClose = EARLY;
    h.w.nowMs += 10_000;
    await h.tick();
    const close = async () => (await h.sql<{ v: string }>(`SELECT v FROM meta WHERE k = 'trading_close'`))[0]?.v;
    expect(await close()).toBe(EARLY.toString());

    // a second order arrives; the node that answers its intake reads is behind the closeEarly block
    h.w.markets.get('1')!.tradingClose = OLD;
    const bid = vec('directTakerBuy');
    fund(h.w, bid.order, 500_000_000n);
    expect((await h.place(bid)).status).toBe(200);
    h.w.markets.get('1')!.tradingClose = EARLY;

    expect(await close()).toBe(EARLY.toString());
  });
});
