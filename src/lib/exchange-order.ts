// The order model of Mako's own order-book markets (OFFCHAIN_MATCHING_PLAN §4.1, §4.2, §4.6): the EIP-712 Order, its
// hash, the Safe message hash an email account signs, field validation, and the contract's step-1 signature rules.
// Pure; no wallet, no network. The typed data is pinned to the shared vectors by
// src/lib/__tests__/exchange-order.test.ts (type string, typehash, domain separator, every order hash).

import { hashTypedData, isAddress, recoverAddress, type Address, type Hex } from 'viem';

export const ORDER_TYPES = {
  Order: [
    { name: 'salt', type: 'uint256' },
    { name: 'maker', type: 'address' },
    { name: 'marketId', type: 'uint256' },
    { name: 'option', type: 'uint8' },
    { name: 'isBuy', type: 'bool' },
    { name: 'price', type: 'uint8' },
    { name: 'size', type: 'uint128' },
    { name: 'expiration', type: 'uint64' },
    { name: 'nonce', type: 'uint64' },
  ],
} as const;

const DOMAIN_TYPES = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
] as const;

export const ORDER_DOMAIN_NAME = 'Mako Market Exchange';
export const ORDER_DOMAIN_VERSION = '1';

export type OrderFields = {
  salt: bigint;
  maker: Address;
  marketId: bigint;
  option: number;
  isBuy: boolean;
  price: number;
  size: bigint;
  expiration: bigint;
  nonce: bigint;
};

export type ExchangeDomain = { chainId: number; exchange: Address };

export class OrderFieldsInvalid extends Error {
  constructor(reason: string) {
    super(`This order is not valid and was not signed: ${reason}.`);
    this.name = 'OrderFieldsInvalid';
  }
}

const U8 = 255;
const U64 = (1n << 64n) - 1n;
const U128 = (1n << 128n) - 1n;
const U256 = (1n << 256n) - 1n;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const isBig = (v: unknown, max: bigint): v is bigint => typeof v === 'bigint' && v >= 0n && v <= max;
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/// Fail-closed field check, run before anything is hashed or shown to a wallet. Beyond the uint widths of §4.1 it
/// applies the app's own rules: price 1 to 99 cents, size a positive multiple of 10^4 (§4.1), and an expiration that is
/// never 0 (§4.1 "the Mako Market app never signs 0").
export function validateOrderFields(o: unknown): asserts o is OrderFields {
  if (typeof o !== 'object' || o === null) throw new OrderFieldsInvalid('no order');
  const f = o as Record<string, unknown>;
  if (!isBig(f.salt, U256)) throw new OrderFieldsInvalid('salt out of range');
  // isAddress also refuses a mixed-case spelling with a bad EIP-55 checksum, which hashing would throw on after the
  // wallet wait (adversary on 8314c94).
  if (typeof f.maker !== 'string' || !ADDRESS.test(f.maker) || !isAddress(f.maker)) throw new OrderFieldsInvalid('maker is not an address');
  if (!isBig(f.marketId, U256)) throw new OrderFieldsInvalid('market out of range');
  if (!isInt(f.option, 0, U8)) throw new OrderFieldsInvalid('option out of range');
  if (typeof f.isBuy !== 'boolean') throw new OrderFieldsInvalid('side is not buy or sell');
  if (!isInt(f.price, 1, 99)) throw new OrderFieldsInvalid('price must be 1 to 99 cents');
  if (!isBig(f.size, U128) || f.size === 0n || f.size % 10_000n !== 0n) throw new OrderFieldsInvalid('size must be a positive multiple of 10000');
  if (!isBig(f.expiration, U64) || f.expiration === 0n) throw new OrderFieldsInvalid('expiration must be set');
  if (!isBig(f.nonce, U64)) throw new OrderFieldsInvalid('nonce out of range');
}

/// The longest expiry the app signs, 7 days (plan 4.3; the matcher's MAX_EXPIRY_AHEAD_S): the contract honours a far
/// future signature for as long as it says, so the cap holds only if the signer itself refuses a longer one.
export const MAX_EXPIRY_AHEAD_S = 7 * 24 * 3600;

/// Refuses an expiry already past or more than MAX_EXPIRY_AHEAD_S ahead of `nowS` (the signer's clock).
export function assertExpiryWindow(o: OrderFields, nowS: number): void {
  if (o.expiration <= BigInt(nowS)) throw new OrderFieldsInvalid('expiration is already past');
  if (o.expiration > BigInt(nowS + MAX_EXPIRY_AHEAD_S)) throw new OrderFieldsInvalid('expiration is more than 7 days ahead');
}

export function exchangeDomain(d: ExchangeDomain) {
  return { name: ORDER_DOMAIN_NAME, version: ORDER_DOMAIN_VERSION, chainId: d.chainId, verifyingContract: d.exchange } as const;
}

export function orderMessage(o: OrderFields) {
  return {
    salt: o.salt,
    maker: o.maker,
    marketId: o.marketId,
    option: o.option,
    isBuy: o.isBuy,
    price: o.price,
    size: o.size,
    expiration: o.expiration,
    nonce: o.nonce,
  };
}

export function orderHash(o: OrderFields, d: ExchangeDomain): Hex {
  return hashTypedData({ domain: exchangeDomain(d), types: ORDER_TYPES, primaryType: 'Order', message: orderMessage(o) });
}

/// EIP-712 of SafeMessage(bytes message = orderHash) under the Safe's own domain (plan §4.2, email row).
export function safeMessageHash(hash: Hex, d: { chainId: number; safe: Address }): Hex {
  return hashTypedData({
    domain: { chainId: d.chainId, verifyingContract: d.safe },
    types: { SafeMessage: [{ name: 'message', type: 'bytes' }] },
    primaryType: 'SafeMessage',
    message: { message: hash },
  });
}

/// The `eth_signTypedData_v4` payload as the JSON string wallets take: the EIP712Domain type listed explicitly, every
/// integer a decimal string.
export function orderTypedDataJson(o: OrderFields, d: ExchangeDomain): string {
  const m = orderMessage(o);
  return JSON.stringify({
    types: { EIP712Domain: DOMAIN_TYPES, Order: ORDER_TYPES.Order },
    primaryType: 'Order',
    domain: { ...exchangeDomain(d), chainId: String(d.chainId) },
    message: { ...m, salt: m.salt.toString(), marketId: m.marketId.toString(), size: m.size.toString(), expiration: m.expiration.toString(), nonce: m.nonce.toString() },
  });
}

/// secp256k1 half order, as OpenZeppelin's ECDSA uses.
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

export type RawSignature = { r: Hex; s: Hex; v: number };

/// Splits a 65-byte hex signature. Null for any other shape.
export function splitSignature(sig: unknown): RawSignature | null {
  if (typeof sig !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(sig)) return null;
  return { r: `0x${sig.slice(2, 66)}` as Hex, s: `0x${sig.slice(66, 130)}` as Hex, v: parseInt(sig.slice(130, 132), 16) };
}

/// The contract's step-1 rules (OpenZeppelin `ECDSA.tryRecover`): 65 bytes, `s` in the lower half and non-zero, `v` 27
/// or 28, a non-zero recovered address. viem's own recovery is more lenient, so it runs only after these pass.
export async function recoverStrict(hash: Hex, signature: unknown): Promise<Address | null> {
  const p = splitSignature(signature);
  if (!p || (p.v !== 27 && p.v !== 28)) return null;
  const s = BigInt(p.s);
  if (s === 0n || s > HALF_N || BigInt(p.r) === 0n) return null;
  try {
    const a = await recoverAddress({ hash, signature: { r: p.r, s: p.s, v: BigInt(p.v) } });
    return /^0x0{40}$/i.test(a) ? null : a;
  } catch {
    return null;
  }
}

export const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
