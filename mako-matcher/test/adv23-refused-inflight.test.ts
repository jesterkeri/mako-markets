// Adversary R23 on 347896d (failed there; fixed: a booking flagged refused while in flight answers account_refused).
// Adversary R23 on 347896d. A booking flagged `refused` while its match is in flight can never be proposed again, is
// hidden from the feed and is dropped at release; intake must not answer that it is booked (same rule as R22 for
// `remove_at_release`, which the fix covered, but `refused` was not).
import { beforeEach, describe, expect, it } from 'vitest';
import { dropRefused } from '../src/book';
import { utcDay } from '../src/settle';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';

const ASK = vec('directMakerSell');
const BID = vec('directTakerBuy');
let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adversary R23: intake answer for a booking flagged refused while its hand-off is awaited', () => {
  it('does not answer booked:true for a booking the account exclusion has already doomed', async () => {
    fund(h.w, ASK.order, 500_000_000n);
    expect((await h.place(ASK)).status).toBe(200);
    fund(h.w, BID.order, 500_000_000n);
    const inner = h.deps.settle;
    h.deps.settle = async (b) => {
      // a tick of this market (or any other path that reads the settler's rows) drops the taker's account for today
      dropRefused(h.state!.storage.sql, [{ maker: BID.order.maker.toLowerCase() as `0x${string}`, day: utcDay(h.w.nowMs) }], h.w.nowMs);
      return inner(b);
    };
    h.settleAccepts = true;
    const r = await h.place(BID);
    const rows = await h.sql(`SELECT in_flight, refused, remove_at_release FROM orders WHERE hash = ?`, BID.hash);
    const feed = (await (await h.call('GET', '/book')).json()) as { levels: { orders: number }[] };
    const answeredBooked = r.status === 200 && r.json.booked === true;
    expect(answeredBooked, `answer ${r.status} ${JSON.stringify(r.json)}; row ${JSON.stringify(rows)}; feed shows ${JSON.stringify(feed.levels)}`).toBe(false);
  });
});
