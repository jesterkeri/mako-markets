// Adversary R33: an off-chain cancel the matcher acknowledged must not be undone by the same signed order arriving
// again. The matcher keeps no record of what it cancelled, so a re-sent (or late) POST of the identical order books it
// and a later crossing order trades it, although the caller was told "cancelled" (plan 6.2 win list: a cancelled
// order traded). The plan's off-chain cancel only accepts risk from the OPERATOR or a thief filling a cancelled order,
// never the matcher's own book taking it back.
import { beforeEach, describe, expect, it } from 'vitest';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adversary R33: an off-chain cancel sticks', () => {
  it('control: a cancelled order is gone from the book and does not trade', async () => {
    const ask = vec('directMakerSell');
    fund(h.w, ask.order, 500_000_000n);
    expect((await h.place(ask)).json).toMatchObject({ ok: true, booked: true });
    const del = await h.call('DELETE', `/orders/${ask.hash}`);
    expect(await del.json()).toMatchObject({ ok: true, removed: true });
    const bid = vec('directTakerBuy');
    fund(h.w, bid.order, 500_000_000n);
    await h.place(bid);
    expect(h.settled).toHaveLength(0);
  });

  it('the same signed order sent again after its cancel is refused, so it never trades', async () => {
    const ask = vec('directMakerSell');
    fund(h.w, ask.order, 500_000_000n);
    expect((await h.place(ask)).json).toMatchObject({ ok: true, booked: true });
    const del = await h.call('DELETE', `/orders/${ask.hash}`);
    expect(await del.json()).toMatchObject({ ok: true, removed: true });

    // the maker's client retries the same signed order (a timeout retry, a second tab)
    const again = await h.place(ask);
    const bid = vec('directTakerBuy');
    fund(h.w, bid.order, 500_000_000n);
    await h.place(bid);

    // either the retry is refused, or at least nothing ever hands the cancelled order to the settler
    const handedCancelled = h.settled.some((s) => JSON.stringify(s).includes(ask.hash));
    expect({ retry: again.json.ok, handedCancelled }).toEqual({ retry: false, handedCancelled: false });
  });
});
