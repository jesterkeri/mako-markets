// Adversary pass on feat/order-signing db8aea6, goals 3 and 4 (OFFCHAIN_MATCHING_PLAN 8.3: "signing refuses ... a signer
// mismatch, and a sign-out during signing"; goal: "a sign-out or signer change").
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { clearEmbeddedSigner, OrderSigningRefused, registerEmbeddedSigner, signOrderForSafe } from '../embedded-signer';
import { setExchangeReleasesForTest } from '../exchange-release-record';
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
const NOW_S = 2_000_000_000 - 3600;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW_S * 1000);
  (globalThis as { window?: unknown }).window = {};
  clearEmbeddedSigner();
  setExchangeReleasesForTest([RECORD]);
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { window?: unknown }).window;
  setExchangeReleasesForTest(null);
});

function setup() {
  const order = toFields(V.orders.safeTakerBuy.fields);
  const ownerKey = V.safes[V.orders.safeTakerBuy.party].owner;
  const acct = privateKeyToAccount(V.keys[ownerKey].privateKey);
  const args = {
    order,
    safe: order.maker as Address,
    magicEoa: acct.address,
    chainId: 10143,
    exchange: EXCHANGE,
    support: { status: 'supported' as const, safe: order.maker as Address, chainId: 10143 },
    form: 'safe' as const,
  };
  return { acct, args };
}

describe('a signer change while the embedded wallet is signing', () => {
  it('control: the same wallet registered again (a provider refresh) does not cancel the signature', async () => {
    const { acct, args } = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const provider = {
      request: async (a: { method: string; params?: unknown[] }): Promise<unknown> => {
        if (a.method === 'eth_chainId') return '0x279f';
        await gate;
        return acct.signMessage({ message: { raw: (a.params as Hex[])[0] } });
      },
    };
    registerEmbeddedSigner(acct.address, provider);
    const attempt = signOrderForSafe(args);
    await Promise.resolve();
    registerEmbeddedSigner(acct.address, provider);
    release();
    await expect(attempt).resolves.toMatch(/^0x[0-9a-f]{130}$/);
  });

  it('the bridge registers another wallet (the account moved to a new embedded signer): the old key signature is not handed back', async () => {
    const { acct, args } = setup();
    const otherName = Object.keys(V.keys).find((k) => V.keys[k].address !== acct.address)!;
    const other = privateKeyToAccount(V.keys[otherName].privateKey);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const provider = {
      request: async (a: { method: string; params?: unknown[] }): Promise<unknown> => {
        if (a.method === 'eth_chainId') return '0x279f';
        await gate;
        return acct.signMessage({ message: { raw: (a.params as Hex[])[0] } });
      },
    };
    registerEmbeddedSigner(acct.address, provider);
    const attempt = signOrderForSafe(args);
    await Promise.resolve();
    await Promise.resolve();
    // Privy hands over a different wallet for this session (plan 8.3: "a signer mismatch" refuses).
    registerEmbeddedSigner(other.address, { request: async () => '0x279f' });
    release();
    await expect(attempt).rejects.toThrow();
  });
});

describe('a refusal names the reason (goal 4)', () => {
  for (const form of ['safe', 'registered'] as const) {
    it(`${form} form: a wallet answering with a v byte that is neither 0, 1, 27 nor 28 is refused as an unusable signature (OrderSigningRefused), not a raw aa-signature error`, async () => {
      const { acct, args } = setup();
      const bad = ('0x' + '11'.repeat(32) + '22'.repeat(32) + '1f') as Hex; // v = 31
      registerEmbeddedSigner(acct.address, { request: async (a) => (a.method === 'eth_chainId' ? '0x279f' : bad) });
      const attempt = signOrderForSafe({ ...args, form, registeredSigner: acct.address });
      await expect(attempt).rejects.toBeInstanceOf(OrderSigningRefused);
    });
  }
});
