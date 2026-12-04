// Shared plumbing for the advsig3 tests: a registered Safe (the real proxy code, one owner, the owner registered as its
// order signer) and an order its owner signed in the registered form, booked through intake.
import { expect } from 'vitest';
import type { Hex } from 'viem';
import type { OrderTuple } from '../src/abi';
import { orderHash } from '../src/order';
import { fund, type Harness } from './harness';
import { EXCHANGE, NOW_MS } from './fake';
import { signWithKey, V, type VecOrder } from './vectors';

export const NOW_S = Math.floor(NOW_MS / 1000);
export const OWNER = V.keys.safeOwnerTaker.address.toLowerCase() as Hex;
export const ZERO = `0x${'0'.repeat(40)}` as Hex;
let salt = 77_000n;

export async function regAccount(h: Harness, n: number, over: Partial<OrderTuple> = {}): Promise<VecOrder> {
  const maker = `0x5afe${n.toString(16).padStart(36, '0')}` as Hex;
  h.w.addSafe(maker, OWNER);
  h.w.orderSigner.set(maker, OWNER);
  const order: OrderTuple = { salt: salt++, maker, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...over };
  const o: VecOrder = { name: 'reg', order, signature: await signWithKey('safeOwnerTaker', order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
  fund(h.w, order, 10n ** 9n);
  expect((await h.place(o)).status, `booking ${n}`).toBe(200);
  return o;
}

export const ids = async (h: Harness) => (await h.sql<{ hash: string }>('SELECT hash FROM orders ORDER BY seq')).map((r) => r.hash);
