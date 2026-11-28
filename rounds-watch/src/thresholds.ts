// When a bot wallet is "running low" (Joshua 2026-11-28): less than 3 days of its normal burn. The burn is MEASURED, not
// guessed: each wallet's real gas spend over the 7 days to 2026-11-28 18:36:19 UTC, from the public Monad testnet RPC
// (blocks 81644651 to 83595006, exactly 604,800 s). Method: eth_getTransactionCount at historical blocks to find every
// block holding a transaction the wallet sent, then each transaction's receipt (gasUsed x effectiveGasPrice). Monad
// charges the gas LIMIT, and its receipts report it as gasUsed, so the figure is the charge. Cross-check: each wallet's
// balance at the first block minus its balance at the last equals the summed gas to the wei (the resolver's balance also
// fell by the 10 MON it sent in the window, which is a transfer, not burn, and is not counted).
//
// The burn is what these wallets spend today: the keeper mostly refunds rounds and pools, the houses book one round each
// every 4 hours, the resolver settles pools. If their work grows, re-measure and update this file.

export const THRESHOLD_DAYS = 3n;
/// The measurement window, in days.
export const BURN_WINDOW_DAYS = 7n;

/// Gas spent over the window, in wei, by label (the wallet addresses are in wrangler.toml [vars]).
export const WINDOW_GAS_WEI = {
  /// 84 transactions (nonce 425 -> 509): 0.958058154 MON.
  keeper: 958_058_154_000_000_000n,
  /// 42 transactions (nonce 210 -> 252): 0.775763244 MON.
  'house-1': 775_763_244_000_000_000n,
  /// 42 transactions (nonce 213 -> 255): 0.780177192 MON.
  'house-2': 780_177_192_000_000_000n,
  /// 16 transactions (nonce 513 -> 529): 0.23612736201 MON; excludes its 10 MON transfer.
  resolver: 236_127_362_010_000_000n,
} as const;

export interface WalletThreshold {
  label: keyof typeof WINDOW_GAS_WEI;
  /// Alert when the balance is below this: THRESHOLD_DAYS of the daily burn.
  thresholdWei: bigint;
  dailyBurnWei: bigint;
}

export const WALLET_THRESHOLDS: WalletThreshold[] = (Object.keys(WINDOW_GAS_WEI) as WalletThreshold['label'][]).map((label) => {
  const dailyBurnWei = WINDOW_GAS_WEI[label] / BURN_WINDOW_DAYS;
  return { label, dailyBurnWei, thresholdWei: THRESHOLD_DAYS * dailyBurnWei };
});
