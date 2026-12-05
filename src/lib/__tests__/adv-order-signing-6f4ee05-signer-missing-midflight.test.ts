// Adversary on 6f4ee05. EmbeddedSignerBridge (PrivyAuth.tsx) calls markEmbeddedSignerMissing() when Privy's wallets
// have loaded and none is the CURRENT user's signer (a different user's `owner`, wallet not listed yet), and
// markEmbeddedSignerUnavailable() when it cannot load the provider. Both clear `active` but, unlike clearEmbeddedSigner
// and a different-address registerEmbeddedSigner, do not move the sign-in generation. So an order signing that is
// waiting for the old wallet's signature when the account moved on is handed the old key's signature. Plan 8.3:
// "signing refuses ... a signer mismatch, and a sign-out during signing" (a signature is never handed back after the
// signer it was made for stopped being this session's signer).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  clearEmbeddedSigner,
  EmbeddedSignerCancelled,
  markEmbeddedSignerMissing,
  markEmbeddedSignerUnavailable,
  registerEmbeddedSigner,
  signOrderForSafe,
} from '../embedded-signer';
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

describe('the bridge declares this session has no signer while the old wallet is mid-signature', () => {
  for (const [name, mark] of [
    ['markEmbeddedSignerMissing (the new user owner has no listed wallet)', markEmbeddedSignerMissing],
    ['markEmbeddedSignerUnavailable (the provider could not be loaded)', markEmbeddedSignerUnavailable],
  ] as const) {
    it(`${name}: the old key's signature is not handed back`, async () => {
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
      attempt.catch(() => {});
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      mark();
      release();
      await expect(attempt).rejects.toBeInstanceOf(EmbeddedSignerCancelled);
    });
  }
});
