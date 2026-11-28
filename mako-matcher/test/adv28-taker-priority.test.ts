// Adversary R28 on cd6cf5d. Two bids cross one resting ask while the settler is busy (the settler takes one proposal at
// a time, so every hand-off during a settlement is refused `busy` and the bids stay on the book). The earlier bid is also
// the better priced. When the settler is free again the alarm walks takers NEWEST first, so the later, lower bid takes the
// ask (plan 2 / 5: price-time priority; plan 7 table "Price-time priority ... off chain").
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { OrderTuple } from '../src/abi';
import { orderHash } from '../src/order';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund, type Harness } from './harness';
import { V, signWithKey, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
let salt = 9000n;

async function mk(key: string, over: Partial<OrderTuple>): Promise<VecOrder> {
  const order: OrderTuple = { salt: salt++, maker: V.keys[key].address.toLowerCase() as Hex, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...over };
  return { name: 'c', order, signature: await signWithKey(key, order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
}

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adversary R28: priority among bids that wait for a busy settler', () => {
  it('the earlier and better bid takes the resting ask, not the later and lower one', async () => {
    const ask = await mk('eoaMaker1', { isBuy: false, price: 50, size: 10_000_000n });
    const bidFirst = await mk('eoaTaker', { isBuy: true, price: 60, size: 10_000_000n });
    const bidSecond = await mk('eoaMaker2', { isBuy: true, price: 55, size: 10_000_000n });
    for (const o of [ask, bidFirst, bidSecond]) fund(h.w, o.order, 10n ** 9n);
    h.settleAccepts = false; // the settler is busy: every hand-off is refused and the marks released
    expect((await h.place(ask)).status).toBe(200);
    expect((await h.place(bidFirst)).status).toBe(200);
    expect((await h.place(bidSecond)).status).toBe(200);
    expect(h.settled.length, 'both bids were handed off while the settler was busy').toBe(2);
    h.settled.length = 0;

    h.settleAccepts = true; // free again: the next tick hands one proposal off
    await h.tick();
    expect(h.settled).toHaveLength(1);
    const taker = (h.settled[0] as { taker: { hash: string } }).taker.hash;
    expect(taker, 'the later, lower bid (55) was given the ask ahead of the earlier, higher bid (60)').toBe(bidFirst.hash);
  });
});
