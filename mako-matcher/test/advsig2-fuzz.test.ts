// Adversary pass 2 on the registered order signer (plan 6.2 "Cancels made on chain"): a seeded schedule of intakes, ticks
// and permanent registry changes (a revoke, or a replacement by another key), with a change that can land at ANY chain
// read of an intake or of a tick. After quiet ticks every order of an account whose registration is gone must be off the
// book, every order of an untouched account must still be on it, and an intake that ran after the change must have
// refused. Changes are never undone, so "dropped at once" and "still valid at the end" cannot disagree.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { OrderTuple } from '../src/abi';
import { SIGNER_ACCOUNTS_PER_TICK } from '../src/config';
import { orderHash } from '../src/order';
import { fresh, fund, type Harness } from './harness';
import { EXCHANGE, NOW_MS } from './fake';
import { signWithKey, V, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
const OWNER = V.keys.safeOwnerTaker.address.toLowerCase() as Hex;
const STRANGER = V.keys.safeOwnerStranger.address.toLowerCase() as Hex;
const ZERO = `0x${'0'.repeat(40)}` as Hex;

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const maker = (n: number) => `0x5afe${n.toString(16).padStart(36, '0')}` as Hex;
let salt = 500_000n;
let touched = new Set<Hex>();

async function mk(h: Harness, n: number, price: number): Promise<VecOrder> {
  const m = maker(n);
  h.w.addSafe(m, OWNER);
  if (!h.w.orderSigner.has(m) && !touched.has(m)) h.w.orderSigner.set(m, OWNER);
  const order: OrderTuple = { salt: salt++, maker: m, marketId: 1n, option: 0, isBuy: true, price, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n };
  const o: VecOrder = { name: 'f', order, signature: await signWithKey('safeOwnerTaker', order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
  fund(h.w, order, 10n ** 9n);
  return o;
}

describe('adversary 2: registry changes at any chain read never leave a dead order on the book', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await fresh('1');
    touched = new Set();
  });

  for (let seed = 1; seed <= 80; seed++) {
    it(`seed ${seed}`, async () => {
      const r = rng(seed);
      const accounts = 2 + Math.floor(r() * (SIGNER_ACCOUNTS_PER_TICK + 3));
      const revoked = new Set<number>();
      const booked = new Map<string, number>(); // hash -> account
      const bookedAfterChange: string[] = [];
      let pendingChange: number | null = null; // account to change at the chosen read
      let calls = 0;
      let at = -1;
      const change = (n: number) => {
        const m = maker(n);
        if (touched.has(m)) return;
        touched.add(m);
        revoked.add(n);
        if (r() < 0.5) h.w.orderSigner.delete(m);
        else h.w.orderSigner.set(m, STRANGER);
        h.w.block += 1n;
        h.w.logSigner(m, h.w.orderSigner.get(m) ?? ZERO, h.w.block);
      };
      h.w.hooks = async () => {
        if (pendingChange !== null && calls++ === at) {
          change(pendingChange);
          pendingChange = null;
        }
        return null;
      };
      const steps = 6 + Math.floor(r() * 8);
      for (let i = 0; i < steps; i++) {
        const k = r();
        const n = 1 + Math.floor(r() * accounts);
        if (k < 0.45) {
          const o = await mk(h, n, 10 + Math.floor(r() * 80));
          const before = revoked.has(n);
          if (r() < 0.5) {
            pendingChange = 1 + Math.floor(r() * accounts);
            calls = 0;
            at = Math.floor(r() * 7);
          }
          const res = await h.place(o);
          pendingChange = null;
          if (res.status === 200 && (res.json as { booked?: boolean }).booked) {
            booked.set(o.hash, n);
            if (before) bookedAfterChange.push(o.hash);
          }
        } else if (k < 0.8) {
          if (r() < 0.5) {
            pendingChange = 1 + Math.floor(r() * accounts);
            calls = 0;
            at = Math.floor(r() * 12);
          }
          h.w.block += BigInt(Math.floor(r() * 3));
          await h.tick();
          pendingChange = null;
        } else {
          change(n);
        }
      }
      // quiet: the chain moves on and ticks run until every queued account was checked
      for (let i = 0; i < 6; i++) {
        h.w.block += 2n;
        await h.tick();
      }
      const rows = await h.sql<{ hash: string; maker: string }>('SELECT hash, maker FROM orders');
      const have = new Set(rows.map((x) => x.hash));
      for (const [hash, n] of booked) {
        const dead = revoked.has(n);
        expect(have.has(hash), `account ${n} ${dead ? 'was revoked and its order is still booked' : 'was never changed and its order is gone'}`).toBe(!dead);
      }
      expect(bookedAfterChange, 'an intake after the change booked a dead order').toEqual([]);
    });
  }
});
