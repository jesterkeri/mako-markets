// Adversary R31 fix: an order with EXPIRY_MARGIN_S or less left is in no proposal (the matcher) and in no settlement
// (the settler, which also sees a proposal that waited in its queue). Each side is tested alone.
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { OrderTuple } from '../src/abi';
import { EXPIRY_MARGIN_S } from '../src/config';
import { orderHash } from '../src/order';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund } from './harness';
import { DIRECT, drive, rows, withSettler } from './settle-helpers';
import { V, signWithKey, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
let salt = 31_000n;
async function mk(key: string, over: Partial<OrderTuple>): Promise<VecOrder> {
  const order: OrderTuple = { salt: salt++, maker: V.keys[key].address.toLowerCase() as Hex, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...over };
  return { name: 'c', order, signature: await signWithKey(key, order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
}

describe('the matcher proposes no order with the margin or less left', () => {
  for (const [who, life, handed] of [
    ['the taker', EXPIRY_MARGIN_S, 0],
    ['the maker', EXPIRY_MARGIN_S, 0],
    ['the taker (control: one second more)', EXPIRY_MARGIN_S + 1, 1],
    ['the maker (control: one second more)', EXPIRY_MARGIN_S + 1, 1],
  ] as const) {
    it(`${who} expiring ${life} s from now: ${handed} hand-off`, async () => {
      const h = await fresh('1');
      h.settleAccepts = true;
      const short = BigInt(NOW_S + life);
      const ask = await mk('eoaMaker1', { isBuy: false, price: 50, ...(who.startsWith('the maker') ? { expiration: short } : {}) });
      const bid = await mk('eoaTaker', { isBuy: true, price: 60, ...(who.startsWith('the taker') ? { expiration: short } : {}) });
      for (const o of [ask, bid]) {
        fund(h.w, o.order, 10n ** 9n);
        expect((await h.place(o)).status).toBe(200);
      }
      expect(h.settled).toHaveLength(handed);
    });
  }
});

describe('the settler settles no order with the margin or less left', () => {
  it('a proposal that waited until a party has the margin left: that party is dropped as expired, nothing is sent', async () => {
    await withSettler(async (sql, r, mkS) => {
      const p = DIRECT();
      const first = [p.taker, ...p.makers].sort((x, y) => Number(x.order.expiration) - Number(y.order.expiration))[0];
      r.w.nowMs = (Number(first.order.expiration) - EXPIRY_MARGIN_S) * 1000;
      await drive(mkS(sql), p);
      expect(r.w.sent).toHaveLength(0);
      expect(r.outcomes).toHaveLength(1);
      expect(r.outcomes[0].body.dropped).toEqual([{ hash: first.hash, reason: 'expired' }]);
      expect(rows(sql, 'SELECT COUNT(*) AS n FROM failures')).toEqual([{ n: 0 }]); // counted against nobody
    });
  });

  it('control: one second more and it is sent', async () => {
    await withSettler(async (sql, r, mkS) => {
      const p = DIRECT();
      r.w.nowMs = (Math.min(Number(p.makers[0].order.expiration), Number(p.taker.order.expiration)) - EXPIRY_MARGIN_S - 1) * 1000;
      await drive(mkS(sql), p);
      expect(r.w.sent).toHaveLength(1);
    });
  });
});
