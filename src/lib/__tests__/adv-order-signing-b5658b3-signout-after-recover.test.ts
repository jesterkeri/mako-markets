// Adversary pass on feat/order-signing b5658b3, goal 3 (OFFCHAIN_MATCHING_PLAN 8.3: "a sign-out during signing
// cancels"; goal: "a sign-out ... at any point, a signature is never handed back"). signOrderForSafe checks
// signInGeneration right after the wallet answers, and then awaits again (recoverStrict / recoverAddress, which are
// async) before it returns the signature, with no generation check after those awaits. A sign-out that lands in that
// window is not seen and the signature of the signed-out account comes back.
//
// The sign-out is injected at every microtask depth N after the wallet answers. Wherever the sign-out ran before the
// call settled, the call must have been refused; a fulfilled signature that was returned after the sign-out is the
// defect.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { clearEmbeddedSigner, registerEmbeddedSigner, signOrderForSafe } from '../embedded-signer';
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

const ticks = async (n: number) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

async function run(form: 'safe' | 'registered', depth: number): Promise<{ signedOutBeforeSettle: boolean; fulfilled: boolean }> {
  clearEmbeddedSigner();
  const order = toFields(V.orders.safeTakerBuy.fields);
  const ownerKey = V.safes[V.orders.safeTakerBuy.party].owner;
  const acct = privateKeyToAccount(V.keys[ownerKey].privateKey);
  let signedOut = false;
  const provider = {
    request: async (a: { method: string; params?: unknown[] }): Promise<unknown> => {
      if (a.method === 'eth_chainId') return '0x279f';
      let sig: Hex;
      if (a.method === 'personal_sign') {
        sig = await acct.signMessage({ message: { raw: (a.params as Hex[])[0] } });
      } else {
        const j = JSON.parse((a.params as string[])[1]);
        sig = await acct.signTypedData({
          domain: { ...j.domain, chainId: Number(j.domain.chainId) },
          types: { Order: j.types.Order },
          primaryType: 'Order',
          message: {
            ...j.message,
            salt: BigInt(j.message.salt),
            marketId: BigInt(j.message.marketId),
            size: BigInt(j.message.size),
            expiration: BigInt(j.message.expiration),
            nonce: BigInt(j.message.nonce),
          },
        });
      }
      // The wallet has answered. The sign-out lands `depth` microtask ticks after the call returns to the signer.
      void ticks(depth).then(() => {
        signedOut = true;
        clearEmbeddedSigner();
      });
      return sig;
    },
  };
  registerEmbeddedSigner(acct.address, provider);
  let signedOutBeforeSettle = false;
  let fulfilled = false;
  const attempt = signOrderForSafe({
    order,
    safe: order.maker as Address,
    magicEoa: acct.address,
    chainId: 10143,
    exchange: EXCHANGE,
    support: { status: 'supported', safe: order.maker as Address, chainId: 10143 },
    form,
    registeredSigner: acct.address,
  });
  await attempt.then(
    () => {
      signedOutBeforeSettle = signedOut;
      fulfilled = true;
    },
    () => {
      signedOutBeforeSettle = signedOut;
    },
  );
  // let a late sign-out finish so it cannot leak into the next run
  await ticks(depth + 5);
  return { signedOutBeforeSettle, fulfilled };
}

describe('a sign-out after the wallet answered but before the signature is returned', () => {
  for (const form of ['safe', 'registered'] as const) {
    it(`${form} form: no signature is handed back after the sign-out ran`, async () => {
      const leaked: number[] = [];
      let sawSignOutBeforeSettle = false;
      for (let depth = 0; depth < 60; depth += 1) {
        const r = await run(form, depth);
        if (r.signedOutBeforeSettle) sawSignOutBeforeSettle = true;
        if (r.signedOutBeforeSettle && r.fulfilled) leaked.push(depth);
      }
      // harness control: the sign-out does land before the call settles at some depth (else this proves nothing)
      expect(sawSignOutBeforeSettle).toBe(true);
      // Depths 1 to 5 are well before the call settles (it settles about 13 ticks after the wallet answers), so a signature
      // fulfilled there was returned after the sign-out ran. Later depths are left out: the sign-out may then land
      // after the call settled but before this harness saw it.
      expect(leaked.filter((d) => d <= 5)).toEqual([]);
    });
  }
});
