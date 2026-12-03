// Adversary R40: a sent call has MINED, but the node that answers the receipt read has not seen its block yet, while the
// node that answers the nonce read has (a provider fronting several nodes does this for a block or two). Recovery then
// sees "nonce passed the logged one, no receipt for the logged hash" and calls the transaction replaced (stranded): its
// orders are reported back as released with NO fill, so the market's book keeps the full size of orders the chain shows
// filled, and the day's cap counts the whole reservation instead of the real charge.
//
// Plan 6.2 "Settle" step 3 / 6.5 "State the settler keeps": the settler reports the result to the market; the book must
// agree with what settled on chain. The chain itself (the exchange's `orders(hash).filled`, which the settler's own
// package already reads for stale marks, R39) tells a stranded call from a settled one, and the settler does not ask it.
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { decodeMatch } from '../src/encode';
import { orderHash } from '../src/order';
import { CHAIN_ID, EXCHANGE } from './fake';
import { DIRECT, drive, rows, withSettler } from './settle-helpers';
import { OP } from './settle-world';

const op = OP.address.toLowerCase() as Hex;

describe('R40: a mined call whose receipt a lagging node does not show yet is not stranded', () => {
  it('the nonce is past the logged one and the chain shows both orders filled: the outcome carries the fills', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.onSend = () => ({ pending: true });
      await drive(mk(sql), DIRECT(), 1);
      expect(r.w.sent).toHaveLength(1);
      const d = decodeMatch(r.w.sent[0].input)!;
      const parties = [d.taker, ...d.makers];
      const fills = [d.takerFill, ...d.fills];
      // The call mined: the nonce read (fresh node) and the exchange's own state show it ...
      r.w.confirmedNonce.set(op, 1n);
      parties.forEach((o, i) => r.w.orders.set(orderHash(o, { chainId: CHAIN_ID, exchange: EXCHANGE }), { filled: fills[i], cancelled: false }));
      // ... but `eth_getTransactionReceipt` is answered by a node one block behind, so it says "none" (r.w.receipts is empty).
      expect(r.w.receipts.size).toBe(0);

      const s = mk(sql);
      for (let i = 0; i < 3; i++) await s.run();

      const done = rows<{ n: number }>(sql, 'SELECT COUNT(*) AS n FROM in_flight')[0].n === 0;
      // Either the settler is still deciding (fine), or what it told the market must include the fills the chain shows.
      if (done) {
        expect(r.outcomes).toHaveLength(1);
        const applied = (r.outcomes[0].body.applied ?? []).map((a) => `${a.hash}:${a.fill}`).sort();
        const want = parties.map((o, i) => `${orderHash(o, { chainId: CHAIN_ID, exchange: EXCHANGE })}:${fills[i]}`).sort();
        expect(applied).toEqual(want);
      }
    });
  });
});
