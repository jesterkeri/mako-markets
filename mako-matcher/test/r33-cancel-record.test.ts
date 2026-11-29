// R33 follow-up pins for the off-chain cancel record: a cancel that arrives before its order is booked still stops
// that booking for a short window, and every record is pruned once nothing can still need it.
import { beforeEach, describe, expect, it } from 'vitest';
import { REFUSED_DROP_KEEP_MS } from '../src/config';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

const records = async () => (await h.sql<{ n: number }>('SELECT COUNT(*) AS n FROM cancelled_orders'))[0].n;

describe('R33: the off-chain cancel record', () => {
  it('a cancel of a hash not yet on the book refuses that order for a short window, then lets it in', async () => {
    const ask = vec('directMakerSell');
    fund(h.w, ask.order, 500_000_000n);
    expect(await (await h.call('DELETE', `/orders/${ask.hash}`)).json()).toMatchObject({ ok: true, removed: false, atRelease: false });
    h.w.nowMs += 5_000;
    await h.tick(); // a tick inside the window keeps the record
    expect((await h.place(ask)).json).toMatchObject({ ok: false, code: 'order_cancelled' });

    h.w.nowMs += REFUSED_DROP_KEEP_MS + 1_000;
    await h.tick();
    expect(await records()).toBe(0);
    expect((await h.place(ask)).json).toMatchObject({ ok: true, booked: true });
  });

  it('a booked order\'s record lasts until the order\'s own expiry, then the tick prunes it', async () => {
    const ask = vec('directMakerSell');
    fund(h.w, ask.order, 500_000_000n);
    expect((await h.place(ask)).json).toMatchObject({ ok: true, booked: true });
    await h.call('DELETE', `/orders/${ask.hash}`);

    h.w.nowMs += REFUSED_DROP_KEEP_MS + 1_000; // past the short window, still before the order's expiry
    await h.tick();
    expect(await records()).toBe(1);
    expect((await h.place(ask)).json).toMatchObject({ ok: false, code: 'order_cancelled' });

    h.w.nowMs = Number(ask.order.expiration) * 1000 + 1_000;
    await h.tick();
    expect(await records()).toBe(0);
  });
});
