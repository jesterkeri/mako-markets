// Codex MATCHER R11, disclosed suspicion 4. After the settler lost its storage, the market's book can be behind the chain
// (an order's fill settled, its outcome never came). A match proposed from that book then reverts `Overfill(<hash>)`
// on the FIRST sighting, and the order was deleted although the chain shows a valid remainder. Now the settler reads
// the order's on-chain fill first: it is reported to the market (`reconcile`), which moves the book to the chain's fill
// when the book is behind it, and the order is dropped only when the chain leaves no valid remainder (cancelled, filled,
// or fewer than MIN_RESTING_SIZE left: the exchange rule that no fill leaves 1 to 9 shares) or the book was not behind.
import { beforeEach, describe, expect, it } from 'vitest';
import { fresh, fund, type Harness } from './harness';
import { DIRECT, drive, withSettler } from './settle-helpers';
import { vec } from './vectors';

const P = DIRECT();
const M = P.makers[0].hash;
const SIZE = BigInt(P.makers[0].order.size);

const overfill = { revert: { name: 'Overfill', args: [M] } };
// A simulated Overfill stands on its second sighting (adversary on 943ef9d): the match is proposed twice.
const twice = async (s: Parameters<typeof drive>[0]) => {
  await drive(s, DIRECT(), 1);
  await drive(s, DIRECT(), 1);
};

describe('Overfill: the settler reads the order on chain before it drops it', () => {
  it('first simulated sighting: the match goes back, nothing dropped or reconciled, the chain is not read', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.sim = () => overfill;
      r.w.orders.set(M, { filled: SIZE, cancelled: false });
      let reads = 0;
      r.w.fail = (_m, name) => {
        if (name === 'aggregate3') reads++;
        return null;
      };
      await drive(mk(sql), DIRECT(), 1);
      const o = r.outcomes.at(-1)!.body;
      expect(o.dropped ?? []).toEqual([]);
      expect(o.reconcile).toBeUndefined();
      expect(o.release).toContain(M);
      expect(reads, 'no order read on the first sighting').toBe(0);
    });
  });

  it('book behind the chain, a valid remainder: reported for reconciliation, not dropped', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.sim = () => overfill;
      r.w.orders.set(M, { filled: 30_000_000n, cancelled: false });
      await twice(mk(sql));
      const o = r.outcomes.at(-1)!.body;
      expect(o.dropped ?? []).toEqual([]);
      expect(o.reconcile).toEqual([{ hash: M, filled: '30000000' }]);
      expect(o.release).toContain(M);
    });
  });

  it('the chain shows the order filled: dropped as before', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.sim = () => overfill;
      r.w.orders.set(M, { filled: SIZE, cancelled: false });
      await twice(mk(sql));
      const o = r.outcomes.at(-1)!.body;
      expect(o.dropped).toEqual([{ hash: M, reason: 'overfill' }]);
      expect(o.reconcile).toBeUndefined();
    });
  });

  it('the chain shows it cancelled: dropped', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.sim = () => overfill;
      r.w.orders.set(M, { filled: 0n, cancelled: true });
      await twice(mk(sql));
      expect(r.outcomes.at(-1)!.body.dropped).toEqual([{ hash: M, reason: 'overfill' }]);
    });
  });

  it('a remainder of 1 to 9 shares is no valid remainder: dropped; exactly 10 shares is kept', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.sim = () => overfill;
      r.w.orders.set(M, { filled: SIZE - 5_000_000n, cancelled: false });
      await twice(mk(sql));
      expect(r.outcomes.at(-1)!.body.dropped).toEqual([{ hash: M, reason: 'overfill' }]);
    });
    await withSettler(async (sql, r, mk) => {
      r.w.sim = () => overfill;
      r.w.orders.set(M, { filled: SIZE - 10_000_000n, cancelled: false });
      await twice(mk(sql));
      const o = r.outcomes.at(-1)!.body;
      expect(o.dropped ?? []).toEqual([]);
      expect(o.reconcile).toEqual([{ hash: M, filled: (SIZE - 10_000_000n).toString() }]);
    });
  });

  it('an unreadable chain keeps the order (nothing dropped, nothing reconciled)', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.sim = () => overfill;
      r.w.fail = (_m, name) => (name === 'aggregate3' ? 'down' : null);
      await twice(mk(sql));
      const o = r.outcomes.at(-1)?.body;
      expect(o?.dropped ?? []).toEqual([]);
      expect(o?.reconcile).toBeUndefined();
    });
  });

  it('the same in a sent transaction that reverted Overfill', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.orders.set(M, { filled: 30_000_000n, cancelled: false });
      r.w.onSend = () => ({ revert: { name: 'Overfill', args: [M] } });
      await drive(mk(sql), DIRECT(), 1);
      const o = r.outcomes.at(-1)!.body;
      expect(o.dropped ?? []).toEqual([]);
      expect(o.reconcile).toEqual([{ hash: M, filled: '30000000' }]);
    });
  });
});

describe('the market applies a reconcile', () => {
  const ASK = vec('directMakerSell');
  const BID = vec('directTakerBuy');
  let h: Harness;
  beforeEach(async () => {
    h = await fresh('1');
    fund(h.w, ASK.order, 500_000_000n);
    fund(h.w, BID.order, 500_000_000n);
    expect((await h.place(ASK)).status).toBe(200);
    expect((await h.place(BID)).status).toBe(200);
  });
  const outcome = (n: number, reconcile: { hash: string; filled: string }[]) => h.call('POST', '/outcome', { body: { id: `${'cd'.repeat(16)}-${n}`, reconcile, release: [] } });
  const book = () => h.sql<{ hash: string; filled: string }>('SELECT hash, filled FROM orders ORDER BY seq');

  it('a book behind the chain moves to the chain fill and keeps the order', async () => {
    expect((await outcome(1, [{ hash: ASK.hash, filled: '30000000' }])).status).toBe(200);
    expect((await book()).find((x) => x.hash === ASK.hash)).toEqual({ hash: ASK.hash, filled: '30000000' });
  });

  it('a book already at the chain fill had a real matcher error: the order is dropped (below it: kept, see r12-overfill-freshness)', async () => {
    expect((await outcome(1, [{ hash: ASK.hash, filled: '30000000' }])).status).toBe(200);
    expect((await outcome(2, [{ hash: ASK.hash, filled: '30000000' }])).status).toBe(200);
    expect((await book()).map((x) => x.hash)).not.toContain(ASK.hash);
  });

  it('a malformed reconcile is refused whole', async () => {
    expect((await outcome(3, [{ hash: ASK.hash, filled: '-1' }])).status).toBe(400);
    expect((await outcome(4, [{ hash: 'nope', filled: '1' }])).status).toBe(400);
  });
});

void P;
