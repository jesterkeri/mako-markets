// Adversary R41 fix: every tick re-reads a rotating slice of booked orders' on-chain state, so a cancel or nonce bump
// the log read missed is still applied. Logs are made to miss everything here (an empty answer for every range) so only
// the sweep can find them.
import { beforeEach, describe, expect, it } from 'vitest';
import { keccak256, toBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { OrderTuple } from '../src/abi';
import { ROLE_CHUNK } from '../src/config';
import { DOMAIN_NAME, DOMAIN_VERSION, ORDER_TYPES, orderHash } from '../src/order';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund, type Harness } from './harness';
import { V, signWithKey, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
let salt = 410_000n;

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

/// A bid from a wallet made from a public label (it controls nothing): MAX_OPEN_ORDERS caps one wallet at 20.
async function labelBid(label: string): Promise<VecOrder> {
  const acct = privateKeyToAccount(keccak256(toBytes(`r41-sweep-${label}`)));
  const order: OrderTuple = { salt: salt++, maker: acct.address.toLowerCase() as Hex, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n };
  const signature = await acct.signTypedData({ domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: 10143, verifyingContract: EXCHANGE }, types: ORDER_TYPES, primaryType: 'Order', message: order });
  return { name: 's', order, signature, hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
}

const booked = async (h: Harness) => (await h.sql<{ hash: string }>('SELECT hash FROM orders ORDER BY seq')).map((r) => r.hash);

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

function blindLogs(h: Harness) {
  h.w.hooks = async (method) => (method === 'eth_getLogs' ? { result: [] } : null);
}

describe('r41: the cancel sweep', () => {
  it('a nonce bump the logs missed drops every order of that maker below the new nonce, and no other', async () => {
    const a = await bid('eoaTaker');
    const b = await bid('eoaMaker1');
    fund(h.w, a.order, 10n ** 9n);
    fund(h.w, b.order, 10n ** 9n);
    expect((await h.place(a)).status).toBe(200);
    expect((await h.place(b)).status).toBe(200);
    blindLogs(h);
    h.w.logNonce(a.order.maker, 1n, h.w.block + 1n);
    h.w.block += 5n;
    await h.tick();
    expect(await booked(h)).toEqual([b.hash]);
  });

  it('rotates: a cancel on an order past the first slice is applied on a later tick', async () => {
    const n = ROLE_CHUNK / 2 + 5;
    const orders: VecOrder[] = [];
    for (let i = 0; i < n; i++) {
      const o = await labelBid(String(Math.floor(i / 20)));
      fund(h.w, o.order, 10n ** 12n);
      expect((await h.place(o)).status).toBe(200);
      orders.push(o);
    }
    blindLogs(h);
    const last = orders[n - 1];
    h.w.logCancelled(last.hash, last.order.maker, h.w.block + 1n);
    h.w.block += 5n;
    await h.tick(); // first slice: the oldest ROLE_CHUNK / 2, not the last one
    expect(await booked(h)).toContain(last.hash);
    await h.tick();
    expect(await booked(h)).not.toContain(last.hash);
    expect((await booked(h)).length).toBe(n - 1);
  }, 120_000);

  it('an unreadable state read changes nothing', async () => {
    const a = await bid('eoaTaker');
    fund(h.w, a.order, 10n ** 9n);
    expect((await h.place(a)).status).toBe(200);
    h.w.hooks = async (method) => (method === 'eth_getLogs' ? { result: [] } : method === 'eth_call' ? { error: { code: -32005, message: 'rate limited' } } : null);
    h.w.logCancelled(a.hash, a.order.maker, h.w.block + 1n);
    h.w.block += 5n;
    await h.tick();
    expect(await booked(h)).toEqual([a.hash]);
  });
});
