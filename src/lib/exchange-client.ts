// Browser side of the gas-free actions on Mako's own order-book markets (email accounts; plan
// .claude/design/OFFCHAIN_MATCHING_PLAN.md section 6.4). Each builds the one call its kind allows and hands it to
// runSponsoredRequest (sponsor -> sign with the embedded wallet -> send), reporting its stage to the confirm sheet.
// The server re-validates everything. The exchange address is checked against the exchange release record before any
// request is made; an empty record or another chain answers at once, with no network call. No UI uses these yet.

import { encodeFunctionData, zeroAddress, type Address, type Hex } from 'viem';

import { runSponsoredRequest, type RunOutcome, type SponsoredStage, type SponsorRequestBody } from './aa-client';
import { assertExchangeRelease, ExchangeReleaseError } from './exchange-release-record';
import { exchangeSponsoredAbi } from './exchange-abi-fragments';
import { USDC_ADDRESS } from './usdc';

export type ExchangeStage = SponsoredStage;

type Common = {
  chainId: number;
  /// The exchange the order book runs on; must be named by the release record.
  exchange: Address;
  /// The embedded wallet that owns the Safe.
  magicEoa: Address;
  onStage?: (stage: ExchangeStage) => void;
};

export type ExchangeOrderTuple = {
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

const APPROVE_ABI = [
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const;

/// Release record empty, wrong chain or unknown exchange: answer at once, with no network call.
function unavailable(args: Common): RunOutcome | null {
  try {
    assertExchangeRelease({ chainId: args.chainId, exchange: args.exchange });
    return null;
  } catch (e) {
    if (e instanceof ExchangeReleaseError) return { kind: 'sponsor_failed', status: 0, error: `exchange_${e.code}` };
    throw e;
  }
}

const onExchange = (to: Address, data: Hex) => ({ to, value: '0x0' as Hex, data });

type Fn = 'withdraw' | 'incrementNonce' | 'mintSets' | 'mergeSets' | 'redeem' | 'setOrderSigner';
type Kind = 'mx_withdraw' | 'mx_cancel_all' | 'mx_mint' | 'mx_merge' | 'mx_redeem' | 'mx_set_order_signer';

async function single(args: Common, kind: Kind, functionName: Fn, callArgs: readonly unknown[]): Promise<RunOutcome> {
  const refused = unavailable(args);
  if (refused) return refused;
  const data = encodeFunctionData({ abi: exchangeSponsoredAbi, functionName, args: callArgs } as never);
  return runSponsoredRequest({ kind, chainId: args.chainId, call: onExchange(args.exchange, data) } as SponsorRequestBody, args.magicEoa, args.onStage);
}

/// Deposit USDC into the exchange as [approve(exchange, amount), deposit(amount)]: the approval is exactly the amount.
export async function runExchangeDeposit(args: Common & { amount: bigint }): Promise<RunOutcome> {
  const refused = unavailable(args);
  if (refused) return refused;
  const approve = { to: USDC_ADDRESS, value: '0x0' as Hex, data: encodeFunctionData({ abi: APPROVE_ABI, functionName: 'approve', args: [args.exchange, args.amount] }) };
  const deposit = onExchange(args.exchange, encodeFunctionData({ abi: exchangeSponsoredAbi, functionName: 'deposit', args: [args.amount] }));
  return runSponsoredRequest({ kind: 'mx_deposit_batched', chainId: args.chainId, calls: [approve, deposit] }, args.magicEoa, args.onStage);
}

export const runExchangeWithdraw = (args: Common & { amount: bigint }) => single(args, 'mx_withdraw', 'withdraw', [args.amount]);

/// Cancel one resting order on chain; its maker must be the account's Safe.
export async function runExchangeCancel(args: Common & { order: ExchangeOrderTuple }): Promise<RunOutcome> {
  const refused = unavailable(args);
  if (refused) return refused;
  const data = encodeFunctionData({ abi: exchangeSponsoredAbi, functionName: 'cancelOrders', args: [[args.order]] } as never);
  return runSponsoredRequest({ kind: 'mx_cancel', chainId: args.chainId, call: onExchange(args.exchange, data) }, args.magicEoa, args.onStage);
}

/// Cancel every resting order of the account at once (the nonce bump).
export const runExchangeCancelAll = (args: Common) => single(args, 'mx_cancel_all', 'incrementNonce', []);
export const runExchangeMint = (args: Common & { marketId: bigint; n: bigint }) => single(args, 'mx_mint', 'mintSets', [args.marketId, args.n]);
export const runExchangeMerge = (args: Common & { marketId: bigint; n: bigint }) => single(args, 'mx_merge', 'mergeSets', [args.marketId, args.n]);
export const runExchangeRedeem = (args: Common & { marketId: bigint }) => single(args, 'mx_redeem', 'redeem', [args.marketId]);
/// Register the account's embedded wallet as its order signer (plan section 4.5): always the session's own EOA.
export const runExchangeSetOrderSigner = (args: Common) => single(args, 'mx_set_order_signer', 'setOrderSigner', [args.magicEoa]);
/// End the registration (plan section 4.5): every order the old key signed for this account stops being valid at once.
export const runExchangeRevokeOrderSigner = (args: Common) => single(args, 'mx_set_order_signer', 'setOrderSigner', [zeroAddress]);
