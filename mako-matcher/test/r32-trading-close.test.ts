// Adversary R32 fix: nothing is proposed (the matcher) or sent (the settler, judged after all its reads) EXPIRY_MARGIN_S
// or less before the market's trading close; the market sends the close it read on chain with each proposal. Each
// check is tested alone.
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { OrderTuple } from '../src/abi';
import { EXPIRY_MARGIN_S } from '../src/config';
import { orderHash } from '../src/order';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund, type Harness } from './harness';
import { DIRECT, drive, withSettler } from './settle-helpers';
import { V, signWithKey, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
let salt = 32_000n;
async function mk(key: string, over: Partial<OrderTuple>): Promise<VecOrder> {
  const order: OrderTuple = { salt: salt++, maker: V.keys[key].address.toLowerCase() as Hex, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...over };
  return { name: 'c', order, signature: await signWithKey(key, order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
}
async function crossing(closeInS: number): Promise<Harness> {
  const h = await fresh('1');
  h.settleAccepts = true;
  h.w.markets.set('1', { ...h.w.markets.get('1')!, tradingClose: BigInt(NOW_S + closeInS) });
  for (const o of [await mk('eoaMaker1', { isBuy: false, price: 50 }), await mk('eoaTaker', { isBuy: true, price: 60 })]) {
    fund(h.w, o.order, 10n ** 9n);
    expect((await h.place(o)).status).toBe(200);
  }
  return h;
}

describe('the matcher proposes nothing within the margin of the trading close', () => {
  it(`close ${EXPIRY_MARGIN_S} s away: no hand-off`, async () => {
    expect((await crossing(EXPIRY_MARGIN_S)).settled).toHaveLength(0);
  });
  it(`close ${EXPIRY_MARGIN_S + 1} s away: handed off, carrying the close it read`, async () => {
    const h = await crossing(EXPIRY_MARGIN_S + 1);
    expect(h.settled).toHaveLength(1);
    expect((h.settled[0] as { tradingClose?: string }).tradingClose).toBe(String(NOW_S + EXPIRY_MARGIN_S + 1));
  });
});

describe('the settler sends nothing within the margin of the trading close it was given', () => {
  for (const [left, sent] of [[EXPIRY_MARGIN_S, 0], [EXPIRY_MARGIN_S + 1, 1]] as const) {
    it(`close ${left} s away when it would sign: ${sent} sent`, async () => {
      await withSettler(async (sql, r, mkS) => {
        const p = { ...DIRECT(), tradingClose: String(Math.floor(r.w.nowMs / 1000) + left) };
        await drive(mkS(sql), p);
        expect(r.w.sent).toHaveLength(sent);
        if (!sent) expect(r.outcomes[0].body.dropped ?? []).toEqual([]); // the orders go back, none dropped
      });
    });
  }
});
