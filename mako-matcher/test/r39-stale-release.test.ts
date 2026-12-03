// Adversary R39: a stale mark (the settler holds no such hand-off) is released only after each order's fill and cancel
// are read from the chain and applied, so a settler that lost its storage after a call settled cannot put a filled
// order back on the book.
import { beforeEach, describe, expect, it } from 'vitest';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

async function handOff() {
  h.settleAccepts = true;
  for (const n of ['directMakerSell', 'directTakerBuy']) {
    const v = vec(n);
    fund(h.w, v.order, 900_000_000n);
    await h.place(v);
  }
  expect(h.settled).toHaveLength(1);
  h.held = [];
  return { sell: vec('directMakerSell'), buy: vec('directTakerBuy') };
}
const book = () => h.sql<{ hash: string; filled: string; in_flight: number }>('SELECT hash, filled, in_flight FROM orders');

describe('stale mark release reads the chain first', () => {
  it('a part fill on chain is kept, the rest stays booked and released', async () => {
    const { sell, buy } = await handOff();
    h.w.orders.set(sell.hash, { filled: 40_000_000n, cancelled: false });
    h.w.orders.set(buy.hash, { filled: 40_000_000n, cancelled: false });
    h.settleAccepts = false; // keep the released pair off the settler for this check
    h.w.nowMs += 10 * 60 * 1000;
    await h.tick();
    const rows = await book();
    expect(rows.map((r) => [r.hash, r.filled, r.in_flight]).sort()).toEqual([
      [buy.hash, '40000000', 0],
      [sell.hash, '40000000', 0],
    ].sort());
  });

  it('an order cancelled on chain is removed, not released', async () => {
    const { sell, buy } = await handOff();
    h.w.orders.set(sell.hash, { filled: 0n, cancelled: true });
    h.settleAccepts = false;
    h.w.nowMs += 10 * 60 * 1000;
    await h.tick();
    expect((await book()).map((r) => r.hash)).toEqual([buy.hash]);
  });

  it('an unreadable chain keeps every mark', async () => {
    await handOff();
    h.w.nowMs += 10 * 60 * 1000;
    h.w.fail = (_m, name) => (name === 'aggregate3' ? 'down' : null);
    await h.tick();
    expect((await book()).every((r) => r.in_flight > 0)).toBe(true);
    expect((await h.alerts()).map((a) => a.code)).not.toContain('stale_mark_released');
  });
});
