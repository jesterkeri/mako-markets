// Supported-wallet pre-check for email Safes (OFFCHAIN_MATCHING_PLAN §4.6, §8.1 last paragraphs). Before the order
// sheet offers a sign button it reads the Safe's code and two settings slots at the latest block: the proxy's code
// hash, storage slot 0 (singleton) and the fallback-handler slot. A mismatch is copy C7; a failed or malformed read
// is a retry state; only an exact match is `supported`. Pure over injected reads: no RPC here.

import { keccak256, type Address, type Hex } from 'viem';

import { SAFE_CONFIG } from './safe-config';
import { SAFE_FALLBACK_SLOT } from './safe-authority-audit';

/// keccak256 of the runtime code of a Safe v1.4.1 proxy as the factory deploys it (the matcher's wallets.ts
/// SAFE_PROXY_CODE_HASH; the test recomputes it from the vendored SafeProxy.runtime.hex).
export const SAFE_PROXY_CODE_HASH: Hex = '0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c';
/// The storage slot holding the singleton in a Safe proxy.
export const SAFE_SINGLETON_SLOT: Hex = '0x0000000000000000000000000000000000000000000000000000000000000000';

export type SafeSupport =
  | { status: 'supported'; safe: Address; chainId: number }
  | { status: 'unsupported'; code: 'C7'; reason: 'no_code' | 'delegation' | 'code_mismatch' | 'singleton_mismatch' | 'handler_mismatch' }
  | { status: 'retry' };

export type SafeReads = {
  /// null = the read failed.
  code: string | null;
  singletonSlot: string | null;
  handlerSlot: string | null;
};

const word = (addr: string) => `0x${addr.slice(2).toLowerCase().padStart(64, '0')}`;
const isHex = (v: unknown): v is string => typeof v === 'string' && /^0x([0-9a-fA-F]{2})*$/.test(v);
const isWord = (v: unknown): v is string => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v);

export function judgeEmailSafe(safe: Address, chainId: number, reads: SafeReads): SafeSupport {
  if (!isHex(reads.code) || !isWord(reads.singletonSlot) || !isWord(reads.handlerSlot)) return { status: 'retry' };
  const code = reads.code.toLowerCase();
  if (code === '0x') return { status: 'unsupported', code: 'C7', reason: 'no_code' };
  if (code.startsWith('0xef0100')) return { status: 'unsupported', code: 'C7', reason: 'delegation' };
  if (keccak256(code as Hex) !== SAFE_PROXY_CODE_HASH) return { status: 'unsupported', code: 'C7', reason: 'code_mismatch' };
  if (reads.singletonSlot.toLowerCase() !== word(SAFE_CONFIG.singleton)) return { status: 'unsupported', code: 'C7', reason: 'singleton_mismatch' };
  if (reads.handlerSlot.toLowerCase() !== word(SAFE_CONFIG.module4337)) return { status: 'unsupported', code: 'C7', reason: 'handler_mismatch' };
  return { status: 'supported', safe, chainId };
}

export type SafeReader = {
  getCode(address: Address): Promise<string | null | undefined>;
  getStorageAt(address: Address, slot: Hex): Promise<string | null | undefined>;
};

/// Reads at the latest block and judges. Any thrown error or missing answer is `retry`, never a sign permission.
export async function precheckEmailSafe(args: { safe: Address; chainId: number; reader: SafeReader }): Promise<SafeSupport> {
  try {
    const [code, singletonSlot, handlerSlot] = await Promise.all([
      args.reader.getCode(args.safe),
      args.reader.getStorageAt(args.safe, SAFE_SINGLETON_SLOT),
      args.reader.getStorageAt(args.safe, SAFE_FALLBACK_SLOT as Hex),
    ]);
    // viem answers undefined for an address with no code; a failed read throws.
    return judgeEmailSafe(args.safe, args.chainId, {
      code: code === undefined ? '0x' : code,
      singletonSlot: singletonSlot ?? null,
      handlerSlot: handlerSlot ?? null,
    });
  } catch {
    return { status: 'retry' };
  }
}
