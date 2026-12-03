// Adversary 47: the cancel sweep reads the market's trading close in the same multicall as the cancel flags, and
// lowers the stored close to whatever it reads ("the stored close only ever moves earlier", market.ts sweepCancels).
// A load-balanced node that has not yet seen the market's creation answers marketOf with the zero struct
// (tradingClose 0, status 0). Zero is "earlier" than every stored close, so the stored close becomes 0, the next tick
// removes EVERY order as closed, and intake never raises the close again (only ever moves earlier), so the market is
// dead for good: nothing matches and every new order is deleted. Plan 6.2: a valid, live, correctly signed order must
// not be dropped because one node answered from an older block than another; the market must not wedge.
import { beforeEach, describe, expect, it } from 'vitest';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

const close = async () => (await h.sql<{ v: string }>(`SELECT v FROM meta WHERE k = 'trading_close'`))[0]?.v;
const count = async () => Number((await h.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM orders`))[0].n);

describe('adversary 47: a sweep answered by a node that does not know the market', () => {
  it('control: a tick that reads the real market keeps the close and the order', async () => {
    const ask = vec('directMakerSell');
    fund(h.w, ask.order, 500_000_000n);
    expect((await h.place(ask)).status).toBe(200);
    h.w.nowMs += 10_000;
    await h.tick();
    expect(await close()).toBe('4000000000');
    expect(await count()).toBe(1);
  });

  it('one sweep answered with the zero market struct does not zero the close or drop the live order', async () => {
    const ask = vec('directMakerSell');
    fund(h.w, ask.order, 500_000_000n);
    expect((await h.place(ask)).status).toBe(200);

    // the node that answers this tick's multicall is behind the market's creation block
    const real = h.w.markets.get('1')!;
    h.w.markets.delete('1');
    h.w.nowMs += 10_000;
    await h.tick();
    h.w.markets.set('1', real);

    // the next tick (any node) sees the real market again
    h.w.nowMs += 10_000;
    await h.tick();
    expect.soft(await close(), 'the stored trading close was lowered to the zero struct and never recovers').toBe('4000000000');
    expect(await count(), 'a live order was removed as "closed" although the market is open until 4,000,000,000').toBe(1);

    // and a fresh order still books and stays
    const bid = vec('directTakerBuy');
    fund(h.w, bid.order, 500_000_000n);
    expect((await h.place(bid)).status).toBe(200);
    h.w.nowMs += 10_000;
    await h.tick();
    expect(await count()).toBeGreaterThan(0);
  });
});
