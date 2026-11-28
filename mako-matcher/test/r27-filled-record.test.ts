// The record of each order's total fill from outcomes (adversary R27 D1, R28 D1): written on every fill with the total,
// and pruned by the tick after REFUSED_DROP_KEEP_MS, on a book that still has orders and on an emptied one.
import { beforeEach, describe, expect, it } from 'vitest';
import { REFUSED_DROP_KEEP_MS } from '../src/config';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';

const ASK = vec('directMakerSell');
const BID = vec('directTakerBuy');
let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

const filledRows = () => h.sql<{ hash: string; filled: string }>(`SELECT hash, filled FROM order_fills`);
const outcome = (body: { id: string } & Record<string, unknown>) => h.call('POST', '/outcome', { body: { ...body, id: `${'ef'.repeat(16)}-${body.id}` } });

describe('order_fills: the total fill outcomes reported', () => {
  it('each fill records the running total; the tick prunes it after the keep window', async () => {
    fund(h.w, ASK.order, 500_000_000n);
    fund(h.w, BID.order, 500_000_000n);
    expect((await h.place(ASK)).status).toBe(200);
    expect((await h.place(BID)).status).toBe(200); // keeps the book non-empty
    const size = BigInt(ASK.order.size);
    expect((await outcome({ id: '1', applied: [{ hash: ASK.hash, fill: (size / 2n).toString() }], release: [] })).status).toBe(200);
    expect(await filledRows()).toEqual([{ hash: ASK.hash, filled: (size / 2n).toString() }]);
    expect((await outcome({ id: '2', applied: [{ hash: ASK.hash, fill: (size - size / 2n).toString() }], release: [] })).status).toBe(200);
    expect(await filledRows()).toEqual([{ hash: ASK.hash, filled: String(ASK.order.size) }]);
    h.w.nowMs += REFUSED_DROP_KEEP_MS - 1_000;
    await h.tick();
    expect(await filledRows(), 'kept inside the window').toEqual([{ hash: ASK.hash, filled: String(ASK.order.size) }]);
    h.w.nowMs += 2_000;
    await h.tick();
    expect(await filledRows(), 'pruned after it').toEqual([]);
  });

  it('pruned on an emptied book too', async () => {
    fund(h.w, ASK.order, 500_000_000n);
    expect((await h.place(ASK)).status).toBe(200);
    expect((await outcome({ id: '3', applied: [{ hash: ASK.hash, fill: String(ASK.order.size) }], release: [] })).status).toBe(200);
    expect(await filledRows()).toEqual([{ hash: ASK.hash, filled: String(ASK.order.size) }]);
    h.w.nowMs += REFUSED_DROP_KEEP_MS + 1_000;
    await h.tick();
    expect(await filledRows()).toEqual([]);
  });
});
