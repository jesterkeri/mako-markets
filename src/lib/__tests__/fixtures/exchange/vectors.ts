// The shared order vectors (order-abi.json, vendored beside this file), made easy to read.
// Every private key in them is derived from a public label and controls nothing.
import type { Address, Hex } from 'viem';

import type { OrderFields } from '../../../exchange-order';
import vectors from './order-abi.json';

export const V = vectors as unknown as {
  keys: Record<string, { privateKey: Hex; address: Address }>;
  safes: Record<string, { address: Address; owner: string; ownerAddress: Address; singleton: Address; fallbackHandler: Address }>;
  domains: Record<string, { name: string; version: string; chainId: number; verifyingContract: Address; separator: Hex }>;
  orders: Record<string, { party: string; kind: 'eoa' | 'safe'; fields: Record<string, unknown> }>;
  signed: Record<string, Record<string, { orderHash: Hex; eoaSignature?: Hex; safeSignature?: Hex; safeMsgHash?: Hex; registeredSignature?: Hex }>>;
  types: Record<string, { type: string; hash: Hex }>;
};

export function toFields(f: Record<string, unknown>): OrderFields {
  return {
    salt: BigInt(f.salt as string),
    maker: f.maker as Address,
    marketId: BigInt(f.marketId as string),
    option: Number(f.option),
    isBuy: Boolean(f.isBuy),
    price: Number(f.price),
    size: BigInt(f.size as string),
    expiration: BigInt(f.expiration as string),
    nonce: BigInt(f.nonce as string),
  };
}
