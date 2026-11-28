// Codex MATCHER R9. F2: an intake's pass chose its taker by hash, so when the request's booking was removed and the same
// signed order booked again before the pass read the book, the pass handed off the newer booking and this request
// reported that hand-off as its own. The pass now takes the request's booking by `seq` (the tick's pass too).
// F3: an `account_refused` answer dropped `handedOff` and `handoff`, so a client could not tell a refusal before any
// hand-off from one whose accepted or unknown hand-off may still settle. Both fields now go with it.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { dropRefused, insertOrder } from '../src/book';
import { utcDay } from '../src/settle';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';

const ASK = vec('directMakerSell');
const BID = vec('directTakerBuy');
let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

const sqlNow = () => h.state!.storage.sql;
const rowOf = (hash: Hex) => sqlNow().exec<{ seq: number; created_at: number; fee: string; filled: string }>(`SELECT seq, created_at, fee, filled FROM orders WHERE hash = ?`, hash).toArray()[0];
type Wire = { taker: { hash: Hex; bookedAt: number }; makers: { hash: Hex }[] };

async function place(v: typeof ASK) {
  fund(h.w, v.order, 500_000_000n);
  return h.place(v);
}

describe('Codex R9 F2: an intake pass tries only its own booking', () => {
  it("the request's booking is cancelled and the same order rebooked before its pass: it hands off nothing; the rebooking is matched as itself", async () => {
    await place(ASK);
    // after BID's insert and before its pass reads the book (the pass reads the clock first): a cancel removes booking 1
    // and another request books the same signed order as booking 2, then waits before its own pass
    const inner = h.deps.now;
    let first: number | null = null;
    let second: number | null = null;
    h.deps.now = () => {
      const t = inner();
      if (first === null && h.state && rowOf(BID.hash)) {
        const r = rowOf(BID.hash);
        first = r.seq;
        sqlNow().exec(`DELETE FROM orders WHERE seq = ?`, r.seq);
        insertOrder(sqlNow(), BID.order, BID.hash, BID.signature, BigInt(r.fee), BigInt(r.filled), t + 1_000);
        second = rowOf(BID.hash).seq;
      }
      return t;
    };
    const a = await place(BID);
    h.deps.now = inner;
    expect(first, 'the replacement ran inside the request').not.toBeNull();
    expect(second).not.toBe(first);
    // A answers for booking 1 alone: gone, and no hand-off of booking 2
    expect(a.status).toBe(200);
    expect(a.json).toMatchObject({ ok: true, booked: false, handedOff: 0, handoff: null });
    expect(h.settled, "booking 2 was not handed off in booking 1's request").toHaveLength(0);
    // booking 2 is still resting and is matched by its own pass (here the tick), with its own booking time
    await h.tick();
    expect(h.settled).toHaveLength(1);
    const p = h.settled[0] as Wire;
    expect(p.taker.hash).toBe(BID.hash);
    expect(p.taker.bookedAt).toBe((await h.sql<{ created_at: number }>(`SELECT created_at FROM orders WHERE seq = ?`, second))[0].created_at);
  });
});

describe('Codex R9 F3: account_refused keeps the hand-off it hides', () => {
  /// BID's own hand-off; while the settler holds it, the taker's account is excluded for today (a refusal read flags it).
  async function refusedDuringHandoff(answer: 'accepted' | 'lost') {
    await place(ASK);
    const inner = h.deps.settle;
    h.deps.settle = async (b) => {
      dropRefused(sqlNow(), [{ maker: BID.order.maker.toLowerCase() as Hex, day: utcDay(h.w.nowMs) }], h.w.nowMs);
      const r = await inner(b);
      if (answer === 'lost') throw new Error('the answer was lost');
      return r;
    };
    h.settleAccepts = true;
    const r = await place(BID);
    h.deps.settle = inner;
    return r;
  }

  it('flagged during an accepted hand-off: 400 account_refused with handedOff 1 and handoff accepted; the marks stay', async () => {
    const r = await refusedDuringHandoff('accepted');
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ ok: false, code: 'account_refused', hash: BID.hash, handedOff: 1, handoff: 'accepted' });
    const rows = await h.sql<{ in_flight: number; refused: number }>(`SELECT in_flight > 0 AS in_flight, refused FROM orders WHERE hash = ?`, BID.hash);
    expect(rows).toEqual([{ in_flight: 1, refused: 1 }]); // in flight until its outcome, then removed as refused
  });

  it('flagged during a hand-off whose answer was lost: 400 account_refused with handedOff 1 and handoff unknown; the marks stay', async () => {
    const r = await refusedDuringHandoff('lost');
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ ok: false, code: 'account_refused', hash: BID.hash, handedOff: 1, handoff: 'unknown' });
    const rows = await h.sql<{ in_flight: number; refused: number }>(`SELECT in_flight > 0 AS in_flight, refused FROM orders WHERE hash = ?`, BID.hash);
    expect(rows).toEqual([{ in_flight: 1, refused: 1 }]);
  });

  it('control: refused before any hand-off: 400 account_refused with handedOff 0 and handoff null', async () => {
    await place(ASK);
    h.refusedEarlier.push({ maker: BID.order.maker.toLowerCase() as Hex, day: utcDay(h.w.nowMs) });
    const inner = h.deps.now;
    let done = false;
    h.deps.now = () => {
      const t = inner();
      if (!done && h.state && rowOf(BID.hash)) {
        done = true;
        dropRefused(sqlNow(), [{ maker: BID.order.maker.toLowerCase() as Hex, day: utcDay(t) }], t);
      }
      return t;
    };
    const r = await place(BID);
    h.deps.now = inner;
    expect(done).toBe(true);
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ ok: false, code: 'account_refused', hash: BID.hash, handedOff: 0, handoff: null });
    expect(h.settled).toHaveLength(0);
  });
});
