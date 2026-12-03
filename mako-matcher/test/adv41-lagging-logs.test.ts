// Adversary R41. The tick reads `eth_blockNumber` and `eth_getLogs` as two separate requests, and the public
// provider fronts several nodes: the block number can come from a node that is ahead of the one that answers the
// log read. A node that has not yet indexed a block answers an empty list for it (no error). The cursor then moves
// to the block number read, so a cancel or nonce bump mined in the blocks the lagging node had not seen is never read
// again: the cancelled order stays on the book (and in the public feed, and counted in its maker's reservations) until
// it expires, up to 7 days, although the chain says it is cancelled.
// Plan 6.2 "Cancels made on chain": read every tick from logs, "and those orders are dropped"; the slice brief: the
// cursor must not move past blocks whose logs were not read.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { OrderTuple } from '../src/abi';
import { orderHash } from '../src/order';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund, type Harness } from './harness';
import { V, signWithKey, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
let salt = 41_000n;

async function mk(key: string, over: Partial<OrderTuple> = {}): Promise<VecOrder> {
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
  return { name: 'c', order, signature: await signWithKey(key, order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
}

async function ids(h: Harness) {
  return (await h.sql<{ hash: string }>('SELECT hash FROM orders ORDER BY seq')).map((r) => r.hash);
}

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adv41: a log read behind the block number read', () => {
  it('a cancel mined in blocks the log node had not indexed is still applied once it has', async () => {
    const a = await mk('eoaTaker');
    fund(h.w, a.order, 10n ** 9n);
    expect((await h.place(a)).status).toBe(200);

    // The chain is at 5030 and the user cancelled at 5025. The node that answers eth_getLogs has indexed up to 5010.
    h.w.block = 5030n;
    h.w.logCancelled(a.hash, a.order.maker, 5025n);
    const logHead = 5010n;
    h.w.hooks = async (method, params) => {
      // Fix of R41 (harness, disclosed): the node answering state reads is unreachable this tick too, so the cancel can
      // only be found after the log cursor has moved past it. Without this, the state sweep finds it at once.
      if (method === 'eth_call') return { error: { code: -32005, message: 'rate limited' } };
      if (method !== 'eth_getLogs') return null;
      const f = params[0] as { fromBlock: Hex; toBlock: Hex };
      const to = BigInt(f.toBlock);
      if (to <= logHead) return null; // fully indexed range: the normal answer
      // a range past what that node has: it answers what it has (nothing in this window)
      return { result: [] };
    };
    await h.tick();
    expect(await ids(h)).toEqual([a.hash]); // not seen yet: expected, the node was behind

    // The log node catches up. The chain is quiet; the next ticks must find the cancel.
    h.w.hooks = null;
    h.w.block = 5040n;
    await h.tick();
    await h.tick();
    expect(await ids(h)).toEqual([]);
  });
});
