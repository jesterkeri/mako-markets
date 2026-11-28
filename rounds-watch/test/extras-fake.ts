// What a fake chain answers for the wallet-balance and house-state reads (the one extra Multicall3 request), shared by
// the watch tests. Returns the answer for one inner read, or null when the read is not one of these.

import { decodeFunctionData, encodeAbiParameters, type Hex } from 'viem';
import { EXTRA_ABI } from '../src/extras';

export interface ExtraWorld {
  /// Balances by lowercase address; a wallet with no entry holds 1,000 MON.
  balances: Record<string, bigint>;
  /// creatorActiveRound for house 1 and house 2.
  houseActive: [bigint, bigint];
  activeCount: bigint;
  maxActive: bigint;
  /// Addresses (lowercase) whose balance read fails inside the Multicall3 call.
  failBalance: Set<string>;
  /// The whole extra request fails (HTTP 503).
  down: boolean;
  houses: [string, string];
}

export const freshExtras = (houses: [string, string]): ExtraWorld => ({
  balances: {},
  houseActive: [0n, 0n],
  activeCount: 0n,
  maxActive: 10n,
  failBalance: new Set(),
  down: false,
  houses,
});

export const MON = 10n ** 18n;

/// True when the read is one of the extra reads.
export function isExtra(data: Hex): boolean {
  try {
    decodeFunctionData({ abi: EXTRA_ABI, data });
    return true;
  } catch {
    return false;
  }
}

export function answerExtra(x: ExtraWorld, data: Hex): { ok: true; result: Hex } | { ok: false } {
  const { functionName, args } = decodeFunctionData({ abi: EXTRA_ABI, data });
  const word = (n: bigint) => encodeAbiParameters([{ type: 'uint256' }], [n]);
  if (functionName === 'getEthBalance') {
    const a = String(args![0]).toLowerCase();
    if (x.failBalance.has(a)) return { ok: false };
    return { ok: true, result: word(x.balances[a] ?? 1000n * MON) };
  }
  if (functionName === 'creatorActiveRound') {
    const a = String(args![0]).toLowerCase();
    return { ok: true, result: word(a === x.houses[0].toLowerCase() ? x.houseActive[0] : x.houseActive[1]) };
  }
  if (functionName === 'activeRoundCount') return { ok: true, result: word(x.activeCount) };
  return { ok: true, result: word(x.maxActive) };
}
