// Adversary pass on feat/order-signing 601be17, goal 5 ("a refusal names the wrong reason or surfaces an internal
// error") with goal 3 ("a sign-out ... at any point" must refuse). OFFCHAIN_MATCHING_PLAN 8.3: "a sign-out during
// signing cancels". Signing out tears the embedded wallet down while a request is pending; the realistic answer from the
// wallet is a rejected request (the iframe/session is gone), not a late signature. signOrderForSafe awaits the provider
// with no handling, so the user is shown the wallet's raw error text instead of the documented sign-in-changed
// refusal (EmbeddedSignerCancelled). The generation check only runs after a request RESOLVES.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { clearEmbeddedSigner, EmbeddedSignerCancelled, registerEmbeddedSigner, signOrderForSafe } from '../embedded-signer';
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
  clearEmbeddedSigner();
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
  };
  return { acct, args };
}

describe('a sign-out while the wallet request is pending, and the wallet answers with an error', () => {
  for (const form of ['safe', 'registered'] as const) {
    it(`${form} form: the user is told the sign-in changed, not the wallet's own error text`, async () => {
      const { acct, args } = setup();
      const provider = {
        request: async (a: { method: string; params?: unknown[] }): Promise<unknown> => {
          if (a.method === 'eth_chainId') return '0x279f';
          // The user signs out while the signature is being made; Privy tears the wallet down and the request rejects.
          clearEmbeddedSigner();
          throw new Error('wallet iframe is no longer available');
        },
      };
      registerEmbeddedSigner(acct.address, provider);
      await expect(
        signOrderForSafe({ ...args, form, registeredSigner: form === 'registered' ? acct.address : undefined }),
      ).rejects.toBeInstanceOf(EmbeddedSignerCancelled);
    });
  }
});
