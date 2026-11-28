// Adversary R29 on 91c96ba. A bid T crosses a resting ask S, but the settler was busy when T arrived, so T waits on the
// book (its hand-off was refused `busy`). When the settler is free again, a NEW ask N arrives. Intake tries only N as a
// taker, and N's makers are every older bid: T is one of them. T is consumed as a MAKER by N at T's own limit (60)
// before T has had its turn as a TAKER against S at 50. Had the settler been free when T arrived, T would have traded
// with S at 50 (plan 2 / 3.2 price-time priority: the later order of a crossing pair is the taker and the resting order
// sets the price; T arrived after S). The same class as R28 D2 (priority between waiting takers), reached through intake.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { OrderTuple } from '../src/abi';
import { orderHash } from '../src/order';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund, type Harness } from './harness';
import { V, signWithKey, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
let salt = 29_000n;

async function mk(key: string, over: Partial<OrderTuple>): Promise<VecOrder> {
  const order: OrderTuple = { salt: salt++, maker: V.keys[key].address.toLowerCase() as Hex, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...over };
  return { name: 'c', order, signature: await signWithKey(key, order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
}

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adversary R29: a waiting taker is not consumed as a maker by a newer order', () => {
  it('bid T (60) waits for ask S (50); a newer ask N (55) must not trade with T, T must trade with S', async () => {
    const ask = await mk('eoaMaker1', { isBuy: false, price: 50 });
    const bid = await mk('eoaTaker', { isBuy: true, price: 60 });
    const newer = await mk('eoaMaker2', { isBuy: false, price: 55 });
    for (const o of [ask, bid, newer]) fund(h.w, o.order, 10n ** 9n);
    h.settleAccepts = false; // the settler is busy: T's hand-off against S is refused and T waits
    expect((await h.place(ask)).status).toBe(200);
    expect((await h.place(bid)).status).toBe(200);
    expect(h.settled.length, 'T was handed off once and refused').toBe(1);
    h.settled.length = 0;

    h.settleAccepts = true; // free again, and a newer ask arrives before the alarm
    expect((await h.place(newer)).status).toBe(200);
    expect(h.settled).toHaveLength(1);
    const p = h.settled[0] as { taker: { hash: string }; makers: { hash: string }[] };
    const parties = [p.taker.hash, ...p.makers.map((m) => m.hash)];
    expect(parties, 'T was matched with the newer ask N at 60 instead of with S at 50').toContain(ask.hash);
    expect(parties).not.toContain(newer.hash);
  });

  it('the same through a newer BID: the earlier waiting bid T takes ask S, not the newer, lower bid N', async () => {
    const ask = await mk('eoaMaker1', { isBuy: false, price: 50 });
    const bid = await mk('eoaTaker', { isBuy: true, price: 60 });
    const newer = await mk('eoaMaker2', { isBuy: true, price: 55 });
    for (const o of [ask, bid, newer]) fund(h.w, o.order, 10n ** 9n);
    h.settleAccepts = false;
    expect((await h.place(ask)).status).toBe(200);
    expect((await h.place(bid)).status).toBe(200);
    h.settled.length = 0;

    h.settleAccepts = true;
    expect((await h.place(newer)).status).toBe(200);
    expect(h.settled).toHaveLength(1);
    const taker = (h.settled[0] as { taker: { hash: string } }).taker.hash;
    expect(taker, 'the later, lower bid (55) took the ask ahead of the earlier, higher bid (60) that was waiting').toBe(bid.hash);
  });
});
