// Adversary pass on feat/order-signing 989c6e9: signOrderForSafe and the release record, attacked with the repo's own
// vectors and test keys (public labels, they control nothing).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { clearEmbeddedSigner, registerEmbeddedSigner, signOrderForSafe } from '../embedded-signer';
import { assertExchangeRelease, setExchangeReleasesForTest } from '../exchange-release-record';
import type { SafeSupport } from '../exchange-safe-support';
import { V, toFields } from './fixtures/exchange/vectors';

const EXCHANGE = getAddress(V.domains.testnet.verifyingContract);
const RECORD = {
  chainId: 10143,
  address: EXCHANGE,
  deployBlock: 1,
  deployTx: ('0x' + '11'.repeat(32)) as Hex,
  sourceCommit: 'test',
  runtimeCodeHash: ('0x' + '22'.repeat(32)) as Hex,
};

type Call = { method: string; params?: unknown[] };
function wallet(keyName: string) {
  const acct = privateKeyToAccount(V.keys[keyName].privateKey);
  const calls: Call[] = [];
  return {
    calls,
    request: async (a: Call): Promise<unknown> => {
      calls.push(a);
      if (a.method === 'eth_chainId') return '0x279f';
      if (a.method === 'personal_sign') return acct.signMessage({ message: { raw: (a.params as Hex[])[0] } });
      throw new Error(`unexpected ${a.method}`);
    },
  };
}
const supported = (safe: Address): SafeSupport => ({ status: 'supported', safe, chainId: 10143 });

// The vectors expire at 2,000,000,000 s; the signers refuse an expiry more than 7 days ahead of their clock, so the
// clock is one hour before it.
const VECTOR_NOW_MS = (2_000_000_000 - 3600) * 1000;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(VECTOR_NOW_MS);
  (globalThis as { window?: unknown }).window = {};
  clearEmbeddedSigner();
  setExchangeReleasesForTest([RECORD]);
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { window?: unknown }).window;
  setExchangeReleasesForTest(null);
});

describe('signOrderForSafe binds the order to the signer, not only to the caller', () => {
  // The adversary's third case (maker Safe not derived from the signing EOA) is not kept: a Safe moved from Magic to
  // Privy keeps its address while its owner key changes, so derivation would refuse real accounts, and the contract's
  // own owner check already refuses such a signature. Archived in .claude/archive/adv-order-signing-989c6e9/.
  it('refuses an expiration that is already past or beyond the 7-day cap (plan 4.3: the app never signs a longer one)', async () => {
    const order = toFields(V.orders.safeTakerBuy.fields);
    const ownerName = V.safes[V.orders.safeTakerBuy.party].owner;
    const owner = V.keys[ownerName].address as Address;
    for (const expiration of [1n, (1n << 64n) - 1n]) {
      const p = wallet(ownerName);
      registerEmbeddedSigner(owner, p);
      await expect(
        signOrderForSafe({ order: { ...order, expiration }, safe: order.maker, magicEoa: owner, chainId: 10143, exchange: EXCHANGE, support: supported(order.maker), form: 'safe' }),
      ).rejects.toBeTruthy();
      expect(p.calls.filter((c) => c.method === 'personal_sign')).toEqual([]);
    }
  });
});

describe('the release record list', () => {
  it('accepts a second reviewed exchange on the same chain (a redeploy keeps the old record beside the new one)', () => {
    const second = { ...RECORD, address: getAddress(V.domains.otherExchange.verifyingContract) };
    setExchangeReleasesForTest([RECORD, second]);
    expect(assertExchangeRelease({ chainId: 10143, exchange: second.address }).address).toBe(second.address);
  });
});
