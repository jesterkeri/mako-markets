// Adversary pass on feat/order-signing 3fc130c, goal 3 (a refusal that can be made without the wallet must not wait for
// it, and must carry its own distinct error). validateOrderFields refuses a mixed-case maker with a bad EIP-55
// checksum up front, with the comment "which hashing would throw on after the wallet wait (adversary on 8314c94)".
// signOrderForSafe also hashes with `args.safe` (safeMessageHash's verifyingContract), but only compares it to the
// maker with sameAddress (case-blind) and never validates its spelling. A `safe` that is the maker's address with one
// letter's case flipped passes every pre-wallet check, waits for the wallet (up to 15 s), asks it eth_chainId, and
// then viem throws InvalidAddressError out of safeMessageHash: a raw library error, no OrderSigningRefused, after the
// wallet was already talked to.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { clearEmbeddedSigner, OrderSigningRefused, registerEmbeddedSigner, signOrderForSafe } from '../embedded-signer';
import { setExchangeReleasesForTest } from '../exchange-release-record';
import type { SafeSupport } from '../exchange-safe-support';
import { V, toFields } from './fixtures/exchange/vectors';

const EXCHANGE = getAddress(V.domains.testnet.verifyingContract);
const RECORD = { chainId: 10143, address: EXCHANGE, deployBlock: 1, deployTx: ('0x' + '11'.repeat(32)) as `0x${string}`, sourceCommit: 'test', runtimeCodeHash: ('0x' + '22'.repeat(32)) as `0x${string}` };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime((2_000_000_000 - 3600) * 1000);
  (globalThis as { window?: unknown }).window = {};
  clearEmbeddedSigner();
  setExchangeReleasesForTest([RECORD]);
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { window?: unknown }).window;
  setExchangeReleasesForTest(null);
});

/// The same address with the case of its first hex letter flipped: a mixed-case spelling whose EIP-55 checksum is wrong.
function badChecksum(a: Address): Address {
  const i = a.slice(2).search(/[a-fA-F]/) + 2;
  const flipped = a[i] === a[i].toLowerCase() ? a[i].toUpperCase() : a[i].toLowerCase();
  const out = `${a.slice(0, i)}${flipped}${a.slice(i + 1)}` as Address;
  expect(out).not.toBe(a);
  expect(out.toLowerCase()).toBe(a.toLowerCase());
  return out;
}

describe('signOrderForSafe with a safe whose checksum spelling is wrong', () => {
  for (const form of ['safe'] as const) {
    it(`form ${form}: refused with OrderSigningRefused before the wallet is asked anything`, async () => {
      const order = toFields(V.orders.safeTakerBuy.fields);
      const keyName = V.safes[V.orders.safeTakerBuy.party].owner;
      const acct = privateKeyToAccount(V.keys[keyName].privateKey);
      const calls: string[] = [];
      const provider = {
        request: async (a: { method: string }) => {
          calls.push(a.method);
          if (a.method === 'eth_chainId') return '0x279f';
          throw new Error(`unexpected ${a.method}`);
        },
      };
      registerEmbeddedSigner(acct.address, provider);
      const safe = badChecksum(order.maker);
      const support: SafeSupport = { status: 'supported', safe, chainId: 10143 };
      const err = await signOrderForSafe({ order, safe, magicEoa: acct.address, chainId: 10143, exchange: EXCHANGE, support, form, registeredSigner: acct.address }).catch((e: unknown) => e);
      expect(err, 'a refusal, not a signature').toBeInstanceOf(Error);
      expect(calls, 'the wallet must not be asked anything for a request that can be refused without it').toEqual([]);
      expect(err, `got ${(err as Error).name}: ${(err as Error).message.slice(0, 80)}`).toBeInstanceOf(OrderSigningRefused);
    });
  }
});
