// The app's order typed data is pinned to the shared vectors (vendored under fixtures/exchange, sha256-checked):
// type string, typehash, domain separator, every order hash, and the Safe message hash. If the contract's Order
// changes, this fails before any signature can.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashDomain, hashTypedData, keccak256, toBytes, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import {
  exchangeDomain,
  ORDER_DOMAIN_NAME,
  ORDER_DOMAIN_VERSION,
  ORDER_TYPES,
  orderHash,
  orderTypedDataJson,
  recoverStrict,
  safeMessageHash,
  validateOrderFields,
} from '../exchange-order';
import { SAFE_PROXY_CODE_HASH } from '../exchange-safe-support';
import { SAFE_FALLBACK_SLOT } from '../safe-authority-audit';
import { V, toFields } from './fixtures/exchange/vectors';

const DIR = join(__dirname, 'fixtures/exchange');
const sha = (f: string) => createHash('sha256').update(readFileSync(join(DIR, f))).digest('hex');

describe('vendored fixtures', () => {
  it('match their recorded sha256', () => {
    const rec = JSON.parse(readFileSync(join(DIR, 'VENDORED_FROM.json'), 'utf8')).sha256 as Record<string, string>;
    expect(Object.keys(rec).sort()).toEqual(['SafeProxy.runtime.hex', 'order-abi.json']);
    for (const [file, hash] of Object.entries(rec)) expect(sha(file), file).toBe(hash);
  });

  it('SAFE_PROXY_CODE_HASH is the hash of the vendored real proxy runtime code', () => {
    const code = readFileSync(join(DIR, 'SafeProxy.runtime.hex'), 'utf8').trim();
    expect(keccak256((code.startsWith('0x') ? code : `0x${code}`) as Hex)).toBe(SAFE_PROXY_CODE_HASH);
  });

  it('SAFE_FALLBACK_SLOT is keccak256("fallback_manager.handler.address")', () => {
    expect(keccak256(toBytes('fallback_manager.handler.address'))).toBe(SAFE_FALLBACK_SLOT);
  });
});

describe('order typed data equals the vectors', () => {
  it('type string and typehash', () => {
    const type = `Order(${ORDER_TYPES.Order.map((f) => `${f.type} ${f.name}`).join(',')})`;
    expect(type).toBe(V.types.order.type);
    expect(keccak256(toBytes(type))).toBe(V.types.order.hash);
  });

  it('domain name, version and separators (testnet, local, other exchange)', () => {
    for (const d of Object.values(V.domains)) {
      expect(d.name).toBe(ORDER_DOMAIN_NAME);
      expect(d.version).toBe(ORDER_DOMAIN_VERSION);
      const sep = hashDomain({
        domain: exchangeDomain({ chainId: d.chainId, exchange: d.verifyingContract }) as never,
        types: {
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' },
          ],
        },
      });
      expect(sep).toBe(d.separator);
    }
  });

  it('every recorded order hash, in every domain', () => {
    for (const [dn, signed] of Object.entries(V.signed)) {
      const d = V.domains[dn];
      for (const [name, s] of Object.entries(signed)) {
        const hash = orderHash(toFields(V.orders[name].fields), { chainId: d.chainId, exchange: d.verifyingContract });
        expect(hash, `${dn}/${name}`).toBe(s.orderHash);
      }
    }
  });

  it('every recorded Safe message hash', () => {
    for (const [dn, signed] of Object.entries(V.signed)) {
      const d = V.domains[dn];
      for (const [name, s] of Object.entries(signed)) {
        if (!s.safeMsgHash) continue;
        const o = toFields(V.orders[name].fields);
        expect(safeMessageHash(s.orderHash, { chainId: d.chainId, safe: o.maker }), `${dn}/${name}`).toBe(s.safeMsgHash);
      }
    }
  });

  it('the typed-data JSON carries the same fields as strings and hashes to the same value', () => {
    const d = V.domains.testnet;
    const o = toFields(V.orders.safeTakerBuy.fields);
    const j = JSON.parse(orderTypedDataJson(o, { chainId: d.chainId, exchange: d.verifyingContract }));
    expect(j.primaryType).toBe('Order');
    expect(j.types.EIP712Domain.map((f: { name: string }) => f.name)).toEqual(['name', 'version', 'chainId', 'verifyingContract']);
    const back = hashTypedData({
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
    expect(back).toBe(V.signed.testnet.safeTakerBuy.orderHash);
  });
});

describe('validateOrderFields refuses', () => {
  const ok = toFields(V.orders.safeTakerBuy.fields);
  const bad: [string, Record<string, unknown>][] = [
    ['price 0', { price: 0 }],
    ['price 100', { price: 100 }],
    ['fractional price', { price: 50.5 }],
    ['size 0', { size: 0n }],
    ['size not a multiple of 10000', { size: 10_001n }],
    ['size above uint128', { size: 1n << 128n }],
    ['expiration 0', { expiration: 0n }],
    ['nonce above uint64', { nonce: 1n << 64n }],
    ['option 256', { option: 256 }],
    ['negative salt', { salt: -1n }],
    ['salt as number', { salt: 1 }],
    ['maker not an address', { maker: '0x12' }],
    ['isBuy not boolean', { isBuy: 1 }],
  ];
  for (const [label, patch] of bad) {
    it(label, () => expect(() => validateOrderFields({ ...ok, ...patch })).toThrow());
  }
  it('accepts every vector order inside the app limits and refuses the vectors that sit outside them', () => {
    // Some vectors exist to prove the contract refuses an out-of-range price; the app must refuse those too.
    for (const [name, o] of Object.entries(V.orders)) {
      const f = toFields(o.fields);
      const inside = f.price >= 1 && f.price <= 99 && f.size > 0n && f.size % 10_000n === 0n && f.expiration > 0n;
      if (inside) expect(() => validateOrderFields(f), name).not.toThrow();
      else expect(() => validateOrderFields(f), name).toThrow();
    }
  });
});

describe('recoverStrict follows the contract step-1 rules', () => {
  const hash = ('0x' + '11'.repeat(32)) as Hex;
  it('refuses wrong length, v 31, v 0, zero r or s, high s', async () => {
    const r = '22'.repeat(32);
    expect(await recoverStrict(hash, '0x' + r)).toBeNull();
    expect(await recoverStrict(hash, '0x' + r + r + '1f')).toBeNull();
    expect(await recoverStrict(hash, '0x' + r + r + '00')).toBeNull();
    expect(await recoverStrict(hash, '0x' + '00'.repeat(32) + r + '1b')).toBeNull();
    expect(await recoverStrict(hash, '0x' + r + '00'.repeat(32) + '1b')).toBeNull();
    expect(await recoverStrict(hash, '0x' + r + 'ff'.repeat(32) + '1b')).toBeNull();
    expect(await recoverStrict(hash, 123)).toBeNull();
  });
});
