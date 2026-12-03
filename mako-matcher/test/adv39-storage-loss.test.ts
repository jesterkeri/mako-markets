// Adversary R39: the settler loses its storage while a settled call's outcome has not been reported.
// The market objects release a mark the settler no longer holds after STALE_MARK_MS (releaseStaleMarks), but the book
// is never reconciled with the chain: an order that settled on chain is booked again as unfilled and handed to the
// settler again. Plan 6.2 "Settle" step 3 and the brief's phase B ("Report back ... fills applied"); the win condition
// "a book that disagrees with what settled on chain ... settler storage loss".
import { beforeEach, describe, expect, it } from 'vitest';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

async function put(names: string[]) {
  for (const n of names) {
    const v = vec(n);
    fund(h.w, v.order, 900_000_000n);
    await h.place(v);
  }
}

describe('adversary R39: a settled call whose outcome the settler lost', () => {
  it('after the stale mark is released the book agrees with the chain: an order the chain shows filled is not booked or handed off again', async () => {
    h.settleAccepts = true;
    await put(['directMakerSell', 'directTakerBuy']);
    expect(h.settled).toHaveLength(1);
    const sell = vec('directMakerSell');
    const buy = vec('directTakerBuy');
    // the call mined and settled on chain: both orders filled whole (100 shares)
    h.w.orders.set(sell.hash, { filled: sell.order.size, cancelled: false });
    h.w.orders.set(buy.hash, { filled: buy.order.size, cancelled: false });
    // the settler's storage is gone: it holds nothing and will never report this outcome
    h.held = [];
    h.w.nowMs += 10 * 60 * 1000;
    await h.tick();
    expect((await h.alerts()).map((a) => a.code)).toContain('stale_mark_released');
    // a few more ticks: nothing filled on chain may reach the settler again
    for (let i = 0; i < 3; i++) {
      h.w.nowMs += 10_000;
      await h.tick();
    }
    const left = await h.sql<{ hash: string; size: string; filled: string }>('SELECT hash, size, filled FROM orders');
    expect(left.filter((o) => BigInt(o.filled) < BigInt(o.size))).toEqual([]);
    expect(h.settled).toHaveLength(1);
  });
});
