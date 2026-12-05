// Order signing for Mako's own order-book markets: the email Safe signer (embedded-signer.ts), the wallet signer
// (wallet-order-signer.ts), the supported-Safe pre-check and the release record. Signatures are produced from the
// vectors' public-label test keys and compared byte for byte with the recorded ones.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress, hashMessage, hashTypedData, keccak256, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  clearEmbeddedSigner,
  EmbeddedSignerCancelled,
  EmbeddedSignerMismatch,
  orderFormFor,
  OrderSigningRefused,
  registerEmbeddedSigner,
  signOrderForSafe,
} from '../embedded-signer';
import {
  assertExchangeRelease,
  EXCHANGE_RELEASES,
  ExchangeReleaseError,
  setExchangeReleasesForTest,
} from '../exchange-release-record';
import { orderHash, safeMessageHash, type OrderFields } from '../exchange-order';
import { judgeEmailSafe, precheckEmailSafe, SAFE_PROXY_CODE_HASH, type SafeSupport } from '../exchange-safe-support';
import { SAFE_CONFIG } from '../safe-config';
import { SAFE_FALLBACK_SLOT } from '../safe-authority-audit';
import { classifyWalletCode, signOrderForWallet, WalletOrderRefused, type TypedDataRequest } from '../wallet-order-signer';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { V, toFields } from './fixtures/exchange/vectors';

const DOMAIN = V.domains.testnet;
const EXCHANGE = getAddress(DOMAIN.verifyingContract);
const RECORD = {
  chainId: 10143,
  address: EXCHANGE,
  deployBlock: 1,
  deployTx: ('0x' + '11'.repeat(32)) as Hex,
  sourceCommit: 'test',
  runtimeCodeHash: ('0x' + '22'.repeat(32)) as Hex,
};

const keyOf = (name: string) => privateKeyToAccount(V.keys[name].privateKey);
const safeOwnerKey = (orderName: string) => V.safes[V.orders[orderName].party].owner;
const word = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;
const proxyCode = ((): Hex => {
  const c = readFileSync(join(__dirname, 'fixtures/exchange/SafeProxy.runtime.hex'), 'utf8').trim();
  return (c.startsWith('0x') ? c : `0x${c}`) as Hex;
})();

type Call = { method: string; params?: unknown[] };

/// A wallet provider backed by a vector test key. `onSign` runs while a signature is being made.
function wallet(keyName: string, opts: { chainId?: string; onSign?: () => void; override?: Partial<Record<string, unknown>> } = {}) {
  const acct = keyOf(keyName);
  const calls: Call[] = [];
  return {
    acct,
    calls,
    request: async (a: Call): Promise<unknown> => {
      calls.push(a);
      if (opts.override && a.method in opts.override) return opts.override[a.method];
      if (a.method === 'eth_chainId') return opts.chainId ?? '0x279f';
      if (a.method === 'personal_sign') {
        opts.onSign?.();
        return acct.signMessage({ message: { raw: (a.params as Hex[])[0] } });
      }
      if (a.method === 'eth_signTypedData_v4') {
        opts.onSign?.();
        const j = JSON.parse((a.params as string[])[1]);
        return acct.signTypedData({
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
      throw new Error(`unexpected ${a.method}`);
    },
  };
}

const supported = (safe: Address, chainId = 10143): SafeSupport => ({ status: 'supported', safe, chainId });

function base(orderName: string) {
  const order = toFields(V.orders[orderName].fields);
  const keyName = safeOwnerKey(orderName);
  const owner = V.keys[keyName].address as Address;
  return { order, keyName, owner, args: { order, safe: order.maker, magicEoa: owner, chainId: 10143, exchange: EXCHANGE, support: supported(order.maker) } };
}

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

describe('the committed release record', () => {
  it('holds exactly the reviewed testnet deployment, so signing refuses any other exchange or chain', async () => {
    expect(EXCHANGE_RELEASES).toEqual([
      {
        chainId: 10143,
        address: '0x21e78f7709dB3cC65D241E9Bd1B726Ca7edE6F59',
        deployBlock: 85569678,
        deployTx: '0x3761678d64d2b2106e6e8c67f4c95af851332912fa00e421fd1ca02238a21314',
        sourceCommit: 'mako-contracts 3ca02b0 (feat/deploy-exchange-v1)',
        runtimeCodeHash: '0x4d4dbd1b48382d32d6d31abb7700fdd783ca5196bd872ea297fbb1d34fe15d6d',
      },
    ]);
    setExchangeReleasesForTest(null);
    const deployed = EXCHANGE_RELEASES[0].address;
    expect(assertExchangeRelease({ chainId: 10143, exchange: deployed.toLowerCase() })).toBe(EXCHANGE_RELEASES[0]);
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return (e as ExchangeReleaseError).code;
      }
      return 'no error';
    };
    expect(code(() => assertExchangeRelease({ chainId: 1, exchange: deployed }))).toBe('wrong_chain');
    expect(EXCHANGE).not.toBe(deployed);
    expect(code(() => assertExchangeRelease({ chainId: 10143, exchange: EXCHANGE }))).toBe('wrong_exchange');
    // The vectors' exchange is not the deployed one, so a real build refuses to sign for it before any wallet call.
    const { args, keyName } = base('safeTakerBuy');
    const p = wallet(keyName);
    registerEmbeddedSigner(args.magicEoa, p);
    await expect(signOrderForSafe({ ...args, form: 'safe' })).rejects.toMatchObject({ code: 'wrong_exchange' });
    expect(p.calls).toEqual([]);
  });

  it('refuses another chain and another exchange address', () => {
    expect(assertExchangeRelease({ chainId: 10143, exchange: EXCHANGE.toLowerCase() }).chainId).toBe(10143);
    expect(() => assertExchangeRelease({ chainId: 1, exchange: EXCHANGE })).toThrow(/network/);
    expect(() => assertExchangeRelease({ chainId: undefined, exchange: EXCHANGE })).toThrow(ExchangeReleaseError);
    expect(() => assertExchangeRelease({ chainId: 10143, exchange: V.domains.otherExchange.verifyingContract })).toThrow(/exchange/);
  });

  it('the test seam refuses to run outside a test process', () => {
    const prev = process.env.NODE_ENV;
    (process.env as Record<string, string>).NODE_ENV = 'production';
    try {
      expect(() => setExchangeReleasesForTest([RECORD])).toThrow(/tests only/);
    } finally {
      (process.env as Record<string, string>).NODE_ENV = prev as string;
    }
  });
});

describe('signOrderForSafe, Safe form', () => {
  for (const name of ['safeTakerBuy', 'safeMakerSell', 'regTakerBuy', 'regMakerSell']) {
    it(`${name}: the provider gets exactly the Safe message hash of the fields, and the signature equals the vector byte for byte`, async () => {
      const { args, keyName, order } = base(name);
      const p = wallet(keyName);
      registerEmbeddedSigner(args.magicEoa, p);
      const sig = await signOrderForSafe({ ...args, form: 'safe' });
      const expectedHash = safeMessageHash(orderHash(order, { chainId: 10143, exchange: EXCHANGE }), { chainId: 10143, safe: order.maker });
      expect(p.calls.filter((c) => c.method === 'personal_sign')).toEqual([{ method: 'personal_sign', params: [expectedHash, args.magicEoa.toLowerCase()] }]);
      expect(expectedHash).toBe(V.signed.testnet[name].safeMsgHash);
      expect(sig).toBe(V.signed.testnet[name].safeSignature);
      expect(sig.endsWith('1f') || sig.endsWith('20')).toBe(true);
    });
  }

  it('refuses a maker that is not the account Safe, without asking the wallet', async () => {
    const { args, keyName, order } = base('safeTakerBuy');
    const p = wallet(keyName);
    registerEmbeddedSigner(args.magicEoa, p);
    const other = V.safes.safeMaker1.address;
    await expect(signOrderForSafe({ ...args, order: { ...order, maker: other }, form: 'safe' })).rejects.toMatchObject({ code: 'maker_not_safe' });
    await expect(signOrderForSafe({ ...args, safe: other, form: 'safe' })).rejects.toMatchObject({ code: 'maker_not_safe' });
    expect(p.calls).toEqual([]);
  });

  it('refuses the wrong chain, the wrong exchange and invalid fields, without asking the wallet', async () => {
    const { args, keyName, order } = base('safeTakerBuy');
    const p = wallet(keyName);
    registerEmbeddedSigner(args.magicEoa, p);
    await expect(signOrderForSafe({ ...args, chainId: 1, form: 'safe' })).rejects.toMatchObject({ code: 'wrong_chain' });
    await expect(signOrderForSafe({ ...args, exchange: V.domains.otherExchange.verifyingContract, form: 'safe' })).rejects.toMatchObject({ code: 'wrong_exchange' });
    await expect(signOrderForSafe({ ...args, order: { ...order, expiration: 0n }, form: 'safe' })).rejects.toThrow(/not valid/);
    expect(p.calls).toEqual([]);
  });

  it("refuses when the wallet itself is on another chain (its own eth_chainId, not the caller's word)", async () => {
    const { args, keyName } = base('safeTakerBuy');
    const p = wallet(keyName, { chainId: '0x1' });
    registerEmbeddedSigner(args.magicEoa, p);
    await expect(signOrderForSafe({ ...args, form: 'safe' })).rejects.toMatchObject({ code: 'wallet_chain_mismatch' });
    expect(p.calls.map((c) => c.method)).toEqual(['eth_chainId']);
    const q = wallet(keyName, { override: { eth_chainId: 'nonsense' } });
    registerEmbeddedSigner(args.magicEoa, q);
    await expect(signOrderForSafe({ ...args, form: 'safe' })).rejects.toMatchObject({ code: 'wallet_chain_mismatch' });
  });

  it('refuses a signer mismatch without asking it to sign', async () => {
    const { args } = base('safeTakerBuy');
    const p = wallet('safeOwnerStranger');
    registerEmbeddedSigner(V.keys.safeOwnerStranger.address as Address, p);
    await expect(signOrderForSafe({ ...args, form: 'safe' })).rejects.toBeInstanceOf(EmbeddedSignerMismatch);
    expect(p.calls).toEqual([]);
  });

  it('refuses an unsupported or unchecked Safe, a Safe on another chain, and another Safe', async () => {
    const { args, keyName, order } = base('safeTakerBuy');
    const p = wallet(keyName);
    registerEmbeddedSigner(args.magicEoa, p);
    await expect(signOrderForSafe({ ...args, support: { status: 'unsupported', code: 'C7', reason: 'code_mismatch' }, form: 'safe' })).rejects.toMatchObject({ code: 'safe_unsupported' });
    await expect(signOrderForSafe({ ...args, support: { status: 'retry' }, form: 'safe' })).rejects.toMatchObject({ code: 'safe_unchecked' });
    await expect(signOrderForSafe({ ...args, support: undefined as unknown as SafeSupport, form: 'safe' })).rejects.toMatchObject({ code: 'safe_unchecked' });
    await expect(signOrderForSafe({ ...args, support: supported(order.maker, 1), form: 'safe' })).rejects.toBeInstanceOf(OrderSigningRefused);
    await expect(signOrderForSafe({ ...args, support: supported(V.safes.safeMaker1.address), form: 'safe' })).rejects.toBeInstanceOf(OrderSigningRefused);
    expect(p.calls).toEqual([]);
  });

  it('a sign-out while the wallet is signing cancels, and so does one before it answers eth_chainId', async () => {
    const { args, keyName } = base('safeTakerBuy');
    const p = wallet(keyName, { onSign: () => clearEmbeddedSigner() });
    registerEmbeddedSigner(args.magicEoa, p);
    await expect(signOrderForSafe({ ...args, form: 'safe' })).rejects.toBeInstanceOf(EmbeddedSignerCancelled);

    const q = wallet(keyName);
    const orig = q.request;
    q.request = async (a) => {
      const r = await orig(a);
      if (a.method === 'eth_chainId') clearEmbeddedSigner();
      return r;
    };
    registerEmbeddedSigner(args.magicEoa, q);
    await expect(signOrderForSafe({ ...args, form: 'safe' })).rejects.toBeInstanceOf(EmbeddedSignerCancelled);
    expect(q.calls.map((c) => c.method)).toEqual(['eth_chainId']);
  });

  it('refuses a signature that is not from the account (a wallet signing with the wrong key) and a non-hex answer', async () => {
    const { args, keyName } = base('safeTakerBuy');
    const wrong = wallet('safeOwnerStranger');
    const p = wallet(keyName, { override: { personal_sign: await keyOf('safeOwnerStranger').signMessage({ message: 'x' }) } });
    registerEmbeddedSigner(args.magicEoa, p);
    await expect(signOrderForSafe({ ...args, form: 'safe' })).rejects.toMatchObject({ code: 'bad_signature' });
    const q = wallet(keyName, { override: { personal_sign: 'nope' } });
    registerEmbeddedSigner(args.magicEoa, q);
    await expect(signOrderForSafe({ ...args, form: 'safe' })).rejects.toMatchObject({ code: 'bad_signature' });
    expect(wrong.calls).toEqual([]);
  });
});

describe('signOrderForSafe, registered form', () => {
  for (const name of ['regTakerBuy', 'regMakerSell']) {
    it(`${name}: the provider gets the Order typed data built from the fields, and the signature equals the vector byte for byte`, async () => {
      const { args, keyName, order, owner } = base(name);
      const p = wallet(keyName);
      registerEmbeddedSigner(owner, p);
      const sig = await signOrderForSafe({ ...args, form: 'registered', registeredSigner: owner });
      const typed = p.calls.filter((c) => c.method === 'eth_signTypedData_v4');
      expect(typed).toHaveLength(1);
      expect(p.calls.some((c) => c.method === 'personal_sign')).toBe(false);
      const [who, json] = typed[0].params as string[];
      expect(who).toBe(owner.toLowerCase());
      const j = JSON.parse(json);
      expect(j.primaryType).toBe('Order');
      expect(j.domain).toEqual({ name: 'Mako Market Exchange', version: '1', chainId: '10143', verifyingContract: EXCHANGE });
      const rebuilt: OrderFields = {
        ...order,
        salt: BigInt(j.message.salt),
        marketId: BigInt(j.message.marketId),
        size: BigInt(j.message.size),
        expiration: BigInt(j.message.expiration),
        nonce: BigInt(j.message.nonce),
        maker: j.message.maker,
        option: j.message.option,
        isBuy: j.message.isBuy,
        price: j.message.price,
      };
      expect(rebuilt).toEqual(order);
      expect(hashTypedData({ domain: { ...j.domain, chainId: 10143 }, types: { Order: j.types.Order }, primaryType: 'Order', message: rebuilt })).toBe(V.signed.testnet[name].orderHash);
      expect(sig).toBe(V.signed.testnet[name].registeredSignature);
    });
  }

  it('refuses unless orderSigner(safe) read on chain equals the embedded EOA, before asking the wallet', async () => {
    const { args, keyName, owner } = base('regTakerBuy');
    const p = wallet(keyName);
    registerEmbeddedSigner(owner, p);
    await expect(signOrderForSafe({ ...args, form: 'registered' })).rejects.toMatchObject({ code: 'registration_mismatch' });
    await expect(signOrderForSafe({ ...args, form: 'registered', registeredSigner: V.keys.safeOwnerStranger.address as Address })).rejects.toMatchObject({ code: 'registration_mismatch' });
    await expect(signOrderForSafe({ ...args, form: 'registered', registeredSigner: '0x0000000000000000000000000000000000000000' })).rejects.toMatchObject({ code: 'registration_mismatch' });
    expect(p.calls).toEqual([]);
  });

  it('keeps every Safe-form refusal: maker, chain, exchange, mismatch, sign-out, unsupported Safe, no record', async () => {
    const { args, keyName, owner, order } = base('regTakerBuy');
    const reg = { ...args, form: 'registered' as const, registeredSigner: owner };
    const p = wallet(keyName, { onSign: () => clearEmbeddedSigner() });
    registerEmbeddedSigner(owner, p);
    await expect(signOrderForSafe({ ...reg, order: { ...order, maker: V.safes.safeMaker1.address } })).rejects.toMatchObject({ code: 'maker_not_safe' });
    await expect(signOrderForSafe({ ...reg, chainId: 1 })).rejects.toMatchObject({ code: 'wrong_chain' });
    await expect(signOrderForSafe({ ...reg, exchange: V.domains.otherExchange.verifyingContract })).rejects.toMatchObject({ code: 'wrong_exchange' });
    await expect(signOrderForSafe({ ...reg, support: { status: 'retry' } })).rejects.toMatchObject({ code: 'safe_unchecked' });
    await expect(signOrderForSafe(reg)).rejects.toBeInstanceOf(EmbeddedSignerCancelled);
    registerEmbeddedSigner(V.keys.safeOwnerStranger.address as Address, wallet('safeOwnerStranger'));
    await expect(signOrderForSafe(reg)).rejects.toBeInstanceOf(EmbeddedSignerMismatch);
    setExchangeReleasesForTest([]);
    await expect(signOrderForSafe(reg)).rejects.toMatchObject({ code: 'no_record' });
  });

  it('refuses a registered signature that is high-s, the wrong length or from another key', async () => {
    const { args, keyName, owner } = base('regTakerBuy');
    const good = V.signed.testnet.regTakerBuy.registeredSignature as Hex;
    const highS = `0x${good.slice(2, 66)}${(0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n - BigInt(`0x${good.slice(66, 130)}`)).toString(16).padStart(64, '0')}${good.endsWith('1b') ? '1c' : '1b'}`;
    for (const bad of [highS, good.slice(0, -2), '0x']) {
      registerEmbeddedSigner(owner, wallet(keyName, { override: { eth_signTypedData_v4: bad } }));
      await expect(signOrderForSafe({ ...args, form: 'registered', registeredSigner: owner })).rejects.toMatchObject({ code: 'bad_signature' });
    }
  });
});

describe('orderFormFor', () => {
  const eoa = V.keys.safeOwnerTaker.address as Address;
  it('registered only when orderSigner(safe) is the embedded EOA', () => {
    expect(orderFormFor({ read: { ok: true, value: eoa }, magicEoa: eoa })).toBe('registered');
    expect(orderFormFor({ read: { ok: true, value: eoa.toUpperCase().replace('0X', '0x') as Address }, magicEoa: eoa })).toBe('registered');
    expect(orderFormFor({ read: { ok: true, value: '0x0000000000000000000000000000000000000000' }, magicEoa: eoa })).toBe('safe');
    expect(orderFormFor({ read: { ok: true, value: V.keys.safeOwnerStranger.address as Address }, magicEoa: eoa })).toBe('safe');
  });
  it('a failed read is a retry, not a guess', () => {
    expect(() => orderFormFor({ read: { ok: false }, magicEoa: eoa })).toThrow(OrderSigningRefused);
  });
});

describe('supported Safe pre-check', () => {
  const safe = V.safes.safeTaker.address as Address;
  const good = { code: proxyCode as string, singletonSlot: word(SAFE_CONFIG.singleton), handlerSlot: word(SAFE_CONFIG.module4337) };
  it('the real proxy code with the right singleton and handler is supported', () => {
    expect(keccak256(proxyCode)).toBe(SAFE_PROXY_CODE_HASH);
    expect(judgeEmailSafe(safe, 10143, good)).toEqual({ status: 'supported', safe, chainId: 10143 });
  });
  it('anything else is C7', () => {
    expect(judgeEmailSafe(safe, 10143, { ...good, code: '0x' })).toMatchObject({ status: 'unsupported', code: 'C7', reason: 'no_code' });
    expect(judgeEmailSafe(safe, 10143, { ...good, code: '0xef0100' + 'ab'.repeat(20) })).toMatchObject({ status: 'unsupported', reason: 'delegation' });
    expect(judgeEmailSafe(safe, 10143, { ...good, code: '0x6080' })).toMatchObject({ status: 'unsupported', reason: 'code_mismatch' });
    expect(judgeEmailSafe(safe, 10143, { ...good, singletonSlot: word(V.keys.eoaTaker.address) })).toMatchObject({ status: 'unsupported', reason: 'singleton_mismatch' });
    expect(judgeEmailSafe(safe, 10143, { ...good, handlerSlot: word(V.keys.eoaTaker.address) })).toMatchObject({ status: 'unsupported', reason: 'handler_mismatch' });
    expect(judgeEmailSafe(safe, 10143, { ...good, handlerSlot: word('0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99') })).toMatchObject({ status: 'unsupported', reason: 'handler_mismatch' });
  });
  it('a failed or malformed read is retry, never supported', () => {
    expect(judgeEmailSafe(safe, 10143, { ...good, code: null })).toEqual({ status: 'retry' });
    expect(judgeEmailSafe(safe, 10143, { ...good, singletonSlot: null })).toEqual({ status: 'retry' });
    expect(judgeEmailSafe(safe, 10143, { ...good, handlerSlot: '0x01' })).toEqual({ status: 'retry' });
    expect(judgeEmailSafe(safe, 10143, { ...good, code: 'garbage' })).toEqual({ status: 'retry' });
  });
  it('the async pre-check reads code, slot 0 and the fallback-handler slot, and a thrown read is retry', async () => {
    const slots: Hex[] = [];
    const reader = {
      getCode: async () => proxyCode as string,
      getStorageAt: async (_a: Address, slot: Hex) => {
        slots.push(slot);
        return slot === SAFE_FALLBACK_SLOT ? word(SAFE_CONFIG.module4337) : word(SAFE_CONFIG.singleton);
      },
    };
    expect((await precheckEmailSafe({ safe, chainId: 10143, reader })).status).toBe('supported');
    expect(slots.sort()).toEqual([('0x' + '00'.repeat(32)) as Hex, SAFE_FALLBACK_SLOT as Hex].sort());
    expect(await precheckEmailSafe({ safe, chainId: 10143, reader: { ...reader, getCode: async () => { throw new Error('rpc down'); } } })).toEqual({ status: 'retry' });
    expect(await precheckEmailSafe({ safe, chainId: 10143, reader: { ...reader, getStorageAt: async () => null } })).toEqual({ status: 'retry' });
    expect(await precheckEmailSafe({ safe, chainId: 10143, reader: { ...reader, getCode: async () => undefined } })).toMatchObject({ status: 'unsupported', reason: 'no_code' });
  });
});

describe('signOrderForWallet', () => {
  const name = 'directTakerBuy';
  const order = toFields(V.orders[name].fields);
  const acct = keyOf('eoaTaker');
  const account = acct.address as Address;
  const typed: TypedDataRequest[] = [];
  const mk = (over: Partial<Parameters<typeof signOrderForWallet>[0]> = {}) => ({
    order,
    chainId: 10143 as number | undefined,
    exchange: EXCHANGE,
    account: account as Address | undefined,
    readCode: async () => '0x' as string | null | undefined,
    signTypedData: async (req: TypedDataRequest) => {
      typed.push(req);
      return acct.signTypedData(req);
    },
    current: () => ({ account, chainId: 10143 as number | undefined }),
    watch: () => () => {}, // a connection that never changes
    ...over,
  });
  beforeEach(() => {
    typed.length = 0;
  });

  it('an EOA signs the Order typed data of the fields, and the signature equals the vector byte for byte', async () => {
    const sig = await signOrderForWallet(mk());
    expect(sig).toBe(V.signed.testnet[name].eoaSignature);
    expect(typed).toHaveLength(1);
    expect(hashTypedData(typed[0])).toBe(V.signed.testnet[name].orderHash);
    expect(typed[0].domain).toEqual({ name: 'Mako Market Exchange', version: '1', chainId: 10143, verifyingContract: EXCHANGE });
  });

  it('a 7702 delegation (0xef0100 prefix) and undefined code may sign', async () => {
    expect(await signOrderForWallet(mk({ readCode: async () => '0xef0100' + 'ab'.repeat(20) }))).toBe(V.signed.testnet[name].eoaSignature);
    expect(await signOrderForWallet(mk({ readCode: async () => undefined }))).toBe(V.signed.testnet[name].eoaSignature);
  });

  it('other code is unsupported (C7) and the wallet is never asked', async () => {
    await expect(signOrderForWallet(mk({ readCode: async () => proxyCode as string }))).rejects.toMatchObject({ code: 'unsupported_wallet' });
    await expect(signOrderForWallet(mk({ readCode: async () => '0x6080' }))).rejects.toMatchObject({ code: 'unsupported_wallet' });
    expect(typed).toEqual([]);
  });

  it('a failed or malformed code read is a retry, never a sign permission', async () => {
    await expect(signOrderForWallet(mk({ readCode: async () => { throw new Error('down'); } }))).rejects.toMatchObject({ code: 'code_read_failed' });
    await expect(signOrderForWallet(mk({ readCode: async () => null }))).rejects.toMatchObject({ code: 'code_read_failed' });
    await expect(signOrderForWallet(mk({ readCode: async () => 'zz' }))).rejects.toMatchObject({ code: 'code_read_failed' });
    expect(typed).toEqual([]);
  });

  it('refuses no record, wrong chain, unknown chain, wrong exchange, not connected, another maker', async () => {
    await expect(signOrderForWallet(mk({ chainId: 1 }))).rejects.toMatchObject({ code: 'wrong_chain' });
    await expect(signOrderForWallet(mk({ chainId: undefined }))).rejects.toMatchObject({ code: 'wrong_chain' });
    await expect(signOrderForWallet(mk({ exchange: V.domains.otherExchange.verifyingContract }))).rejects.toMatchObject({ code: 'wrong_exchange' });
    await expect(signOrderForWallet(mk({ account: undefined }))).rejects.toMatchObject({ code: 'not_connected' });
    await expect(signOrderForWallet(mk({ account: V.keys.eoaMaker1.address as Address }))).rejects.toMatchObject({ code: 'maker_not_wallet' });
    await expect(signOrderForWallet(mk({ order: { ...order, price: 0 } }))).rejects.toThrow(/not valid/);
    setExchangeReleasesForTest([]);
    await expect(signOrderForWallet(mk())).rejects.toMatchObject({ code: 'no_record' });
    expect(typed).toEqual([]);
  });

  it('refuses a signature that is not plain ECDSA from the account (a 7702 wallet answering otherwise)', async () => {
    const other = await keyOf('eoaMaker1').signTypedData({ ...typedFor(order) });
    await expect(signOrderForWallet(mk({ signTypedData: async () => other }))).rejects.toBeInstanceOf(WalletOrderRefused);
    await expect(signOrderForWallet(mk({ signTypedData: async () => ('0x' + 'ab'.repeat(200)) as Hex }))).rejects.toMatchObject({ code: 'bad_signature' });
  });

  it('classifies code', () => {
    expect(classifyWalletCode('0x')).toBe('none');
    expect(classifyWalletCode('0xEF0100aa')).toBe('delegation');
    expect(classifyWalletCode('0x6080')).toBe('contract');
  });
});

function typedFor(order: OrderFields): TypedDataRequest {
  return {
    domain: { name: 'Mako Market Exchange', version: '1', chainId: 10143, verifyingContract: EXCHANGE },
    types: { Order: [
      { name: 'salt', type: 'uint256' },
      { name: 'maker', type: 'address' },
      { name: 'marketId', type: 'uint256' },
      { name: 'option', type: 'uint8' },
      { name: 'isBuy', type: 'bool' },
      { name: 'price', type: 'uint8' },
      { name: 'size', type: 'uint128' },
      { name: 'expiration', type: 'uint64' },
      { name: 'nonce', type: 'uint64' },
    ] } as TypedDataRequest['types'],
    primaryType: 'Order',
    message: order,
  };
}

describe('anvil fixture', () => {
  it.skip('isValidSignature of the Safe-form output against a local-fork Safe: skipped, needs the Safe v1.4.1 singleton and Safe4337Module bytecode, which are not vendored (only the proxy runtime code and the factory are); the contracts repo already proves these exact vector signatures against the real exchange and Safe, and this file pins our output to them byte for byte', () => {});
});

// keep imports used
void hashMessage;
