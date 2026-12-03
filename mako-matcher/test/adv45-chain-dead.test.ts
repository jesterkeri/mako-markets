// Adversary R45: orders the chain says can never fill must leave the book once the nodes answer.
//  1. The admin (or resolver) calls closeEarly: the contract lowers the market's tradingClose to now and emits
//     TradingClosedEarly. The market object read tradingClose once, at intake, so its own close stays in the future.
//  2. The log read fails for a range that holds a dense block (a provider's "too many results" answer). The cancel
//     sweep reads state through Multicall3 and needs no logs, but it runs in the same try as the log read.
import { encodeAbiParameters, encodeEventTopics, type Hex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { EXCHANGE_ABI, type OrderTuple } from '../src/abi';
import { orderHash } from '../src/order';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund, type Harness } from './harness';
import { V, signWithKey, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
let salt = 450_000n;

async function bid(key: string, over: Partial<OrderTuple> = {}): Promise<VecOrder> {
  const order: OrderTuple = {
    salt: salt++,
    maker: V.keys[key].address.toLowerCase() as Hex,
    marketId: 1n,
    option: 0,
    isBuy: true,
    price: 20,
    size: 10_000_000n,
    expiration: BigInt(NOW_S + 86_400),
    nonce: 0n,
    ...over,
  };
  return { name: 's', order, signature: await signWithKey(key, order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
}

const booked = async (h: Harness) => (await h.sql<{ hash: string }>('SELECT hash FROM orders ORDER BY seq')).map((r) => r.hash);

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adversary R45: dead orders stay booked', () => {
  it('closeEarly on chain: every order of the market leaves the book and the feed within a minute of ticks', async () => {
    // two bids that do not cross: nothing is ever proposed, so no simulation can report TradingClosed
    const a = await bid('eoaTaker');
    const b = await bid('eoaMaker1');
    fund(h.w, a.order, 10n ** 9n);
    fund(h.w, b.order, 10n ** 9n);
    expect((await h.place(a)).status).toBe(200);
    expect((await h.place(b)).status).toBe(200);

    // the contract's closeEarly: tradingClose moves to now, and TradingClosedEarly is emitted
    h.w.block += 1n;
    h.w.markets.get('1')!.tradingClose = BigInt(NOW_S);
    h.w.logs.push({
      block: h.w.block,
      topics: encodeEventTopics({ abi: EXCHANGE_ABI, eventName: 'TradingClosedEarly', args: { marketId: 1n } }) as Hex[],
      data: encodeAbiParameters([{ type: 'uint64' }], [BigInt(NOW_S)]),
    });

    for (let i = 0; i < 6; i++) {
      h.w.block += 4n;
      h.w.nowMs += 10_000;
      await h.tick();
    }
    const feed = (await (await h.call('GET', '/book')).json()) as { levels: unknown[] };
    expect({ booked: await booked(h), levels: feed.levels.length }).toEqual({ booked: [], levels: 0 });
  });

  it.each([true, false])('a log range the provider will not return does not stop the cancel sweep (poisoned range: %s)', async (poisoned) => {
    const a = await bid('eoaTaker');
    const b = await bid('eoaMaker1');
    fund(h.w, a.order, 10n ** 9n);
    fund(h.w, b.order, 10n ** 9n);
    expect((await h.place(a)).status).toBe(200);
    expect((await h.place(b)).status).toBe(200);

    // block D holds many logs of strangers; a request for more than one block that includes D is refused, a request for
    // the single block D is answered (as a provider that caps results per request does)
    const D = h.w.block + 2n;
    h.w.block = D + 3n;
    for (let i = 0; i < 3; i++) h.w.logCancelled(`0x${(0xabc0 + i).toString(16).padStart(64, '0')}` as Hex, '0x00000000000000000000000000000000000000aa', D);
    h.w.hooks = async (method, params) => {
      if (!poisoned || method !== 'eth_getLogs') return null;
      const f = params[0] as { fromBlock: Hex; toBlock: Hex };
      const from = BigInt(f.fromBlock);
      const to = BigInt(f.toBlock);
      return from <= D && D <= to && to > from ? { error: { code: -32005, message: 'query returned more than 10000 results' } } : null;
    };
    // the maker of `b` cancels it on chain after block D (state and log)
    h.w.logCancelled(b.hash, b.order.maker, D + 2n);

    for (let i = 0; i < 4; i++) {
      h.w.nowMs += 10_000;
      await h.tick();
    }
    expect(await booked(h)).toEqual([a.hash]);
  });
});
