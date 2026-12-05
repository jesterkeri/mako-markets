// Adversary pass on feat/order-signing 8314c94, goal 3: the checks run once at the start; the signature is made later.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { clearEmbeddedSigner, registerEmbeddedSigner, signOrderForSafe } from '../embedded-signer';
import { setExchangeReleasesForTest } from '../exchange-release-record';
import { signOrderForWallet } from '../wallet-order-signer';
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

describe('the expiry window holds at the moment of signing, not only when the call started', () => {
  it('wallet account: an order that expires while the wallet prompt is open is not signed', async () => {
    const order = { ...toFields(V.orders.directTakerBuy.fields), expiration: BigInt(NOW_S + 60) };
    const acct = privateKeyToAccount(V.keys[V.orders.directTakerBuy.party].privateKey);
    let signedAt = 0;
    const attempt = signOrderForWallet({
      order: { ...order, maker: acct.address },
      chainId: 10143,
      exchange: EXCHANGE,
      account: acct.address,
      readCode: async () => '0x',
      signTypedData: async (req) => {
        // the user takes ten minutes to confirm in the wallet; the order's 60 s are long gone
        vi.setSystemTime((NOW_S + 600) * 1000);
        signedAt = Math.floor(Date.now() / 1000);
        return acct.signTypedData(req as never);
      },
      current: () => ({ account: acct.address, chainId: 10143 }),
      watch: () => () => {}, // a connection that never changes
    });
    await expect(attempt).rejects.toThrow(/expir/i);
    // The wallet is asked while the order is live (signedAt is the clock this test moved inside the prompt); what the
    // rule forbids is handing that signature back. (Claude, 2026-12-04: the original line also required the clock not
    // to have moved, which this test itself does, so no code could pass it.)
    expect(signedAt).toBe(NOW_S + 600);
  });

  it('email account: an order that expires while the embedded wallet is still loading is not signed', async () => {
    const o = V.orders.safeTakerBuy;
    const order = { ...toFields(o.fields), expiration: BigInt(NOW_S + 5) };
    const owner = V.safes[o.party].ownerAddress as Address;
    const acct = privateKeyToAccount(V.keys[V.safes[o.party].owner].privateKey);
    let personalSigns = 0;
    const attempt = signOrderForSafe({
      order,
      safe: order.maker,
      magicEoa: owner,
      chainId: 10143,
      exchange: EXCHANGE,
      support: { status: 'supported', safe: order.maker, chainId: 10143 },
      form: 'safe',
    });
    // Privy hands the wallet over 14 s later (the app waits up to 15 s for it); the order's 5 s are past.
    vi.setSystemTime((NOW_S + 14) * 1000);
    registerEmbeddedSigner(owner, {
      request: async (a) => {
        if (a.method === 'eth_chainId') return '0x279f';
        if (a.method === 'personal_sign') {
          personalSigns++;
          return acct.signMessage({ message: { raw: (a.params as Hex[])[0] } });
        }
        throw new Error('unexpected');
      },
    });
    await expect(attempt).rejects.toThrow(/expir/i);
    expect(personalSigns).toBe(0);
  });
});

describe('an invalid order is named as an invalid order', () => {
  it('a maker whose mixed-case spelling fails the EIP-55 checksum is refused as OrderFieldsInvalid before any wallet wait', async () => {
    const o = V.orders.safeTakerBuy;
    const good = getAddress(toFields(o.fields).maker);
    // flip the case of the first letter of the checksummed address: still 40 hex digits, no longer a valid checksum
    const i = good.slice(2).search(/[a-fA-F]/) + 2;
    const c = good[i];
    const flipped = `${good.slice(0, i)}${c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()}${good.slice(i + 1)}` as Address;
    const owner = V.safes[o.party].ownerAddress as Address;
    const order = { ...toFields(o.fields), maker: flipped };
    // no wallet is registered: a refusal that needs no wallet must not wait for one
    const attempt = signOrderForSafe({
      order,
      safe: flipped,
      magicEoa: owner,
      chainId: 10143,
      exchange: EXCHANGE,
      support: { status: 'supported', safe: flipped, chainId: 10143 },
      form: 'safe',
    });
    const raced = await Promise.race([
      attempt.then(
        () => 'signed',
        (e: Error) => e.name,
      ),
      new Promise((r) => setTimeout(() => r('still waiting for the wallet'), 200)),
    ]);
    expect(raced).toBe('OrderFieldsInvalid');
  });
});
