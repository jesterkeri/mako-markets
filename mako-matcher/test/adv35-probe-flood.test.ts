// Adversary R35 probe: a persistent node outage must not write one alert row per tick per kind forever.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { OrderTuple } from '../src/abi';
import { orderHash } from '../src/order';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund, type Harness } from './harness';
import { V, signWithKey, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
let salt = 35_000n;
async function mk(key: string, over: Partial<OrderTuple> = {}): Promise<VecOrder> {
  const order: OrderTuple = { salt: salt++, maker: V.keys[key].address.toLowerCase() as Hex, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...over };
  return { name: 'c', order, signature: await signWithKey(key, order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
}
let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adversary R35: alerts under a persistent outage', () => {
  it('30 ticks of a dead node leave at most a few alert rows per kind', async () => {
    const a = await mk('eoaTaker');
    fund(h.w, a.order, 10n ** 9n);
    expect((await h.place(a)).status).toBe(200);
    h.w.fail = () => 'down';
    h.settlerDown = true;
    for (let i = 0; i < 30; i++) {
      h.w.nowMs += 10_000;
      await h.tick();
    }
    const rows = await h.alerts();
    const per = new Map<string, number>();
    for (const r of rows) per.set(r.code, (per.get(r.code) ?? 0) + 1);
    expect(Math.max(0, ...per.values())).toBeLessThanOrEqual(3);
  });
});
