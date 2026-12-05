import 'server-only';
// ----------------------------------------------------------------------------
// src/lib/exchange-call-allowlist.ts
//
// Validators for the gas-free actions on Mako's own order-book markets (MakoOutcomeExchangeV1), spec
// .claude/design/OFFCHAIN_MATCHING_PLAN.md §6.4 (and §4.5 for mx_set_order_signer). Companion to aa-call-allowlist.ts
// the way rounds-call-allowlist.ts is: aa-call-allowlist routes a call here only when its target is the exchange.
//
// Every call must target exactly an exchange named by the exchange release record (exchange-release-record.ts, the
// only source of the address), carry value 0, and be the canonical encoding of the one function its kind allows:
//   mx_deposit_batched   [approve(EXCHANGE, <amount>) on USDC, deposit(<same amount>)]
//   mx_withdraw          withdraw(amount > 0)                                   (exit allowance bucket)
//   mx_cancel            cancelOrders([one order]) whose maker is the session's Safe
//   mx_cancel_all        incrementNonce()                                       (exit allowance bucket)
//   mx_mint              mintSets(marketId, n)  n > 0 and a whole lot
//   mx_merge             mergeSets(marketId, n) n > 0 and a whole lot
//   mx_redeem            redeem(marketId)
//   mx_set_order_signer  setOrderSigner(<the session's recorded embedded EOA>), or setOrderSigner(address(0)) to revoke
// The contract enforces everything stateful (balances, market state, pause); these checks only refuse to sponsor
// calls that are malformed or certain to revert. While the release record is empty (today) or names another chain,
// every kind is refused with mx_unavailable / mx_bad_target and nothing is sponsored or sent.
//
// Signatures are taken from the compiled MakoOutcomeExchangeV1 (mako-contracts, methodIdentifiers): the selectors
// below are pinned in the tests, so a drift in either copy fails.
// ----------------------------------------------------------------------------

import { decodeFunctionData, encodeFunctionData, zeroAddress, type Address, type Hex } from 'viem';

import { NotAllowedError } from '@/lib/aa-call-allowlist';
import { MONAD_TESTNET_ID } from '@/lib/chain';
import { assertExchangeRelease, ExchangeReleaseError } from '@/lib/exchange-release-record';
import { exchangeSponsoredAbi, MX_LOT, MX_SELECTORS } from '@/lib/exchange-abi-fragments';
import { USDC_ADDRESS } from '@/lib/usdc';

export { MX_LOT, MX_SELECTORS, MX_SIGNATURES, exchangeSponsoredAbi } from '@/lib/exchange-abi-fragments';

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

export type MxCall = { to: Address; value: bigint; data: Hex };
/// `embeddedEoa` is the session's recorded embedded wallet, the only signer mx_set_order_signer may register.
export type MxContext = { chainId: number; safeAddress: Address; embeddedEoa?: Address | null };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/// The exchange record entry `to` names, or a refusal. Empty record: mx_unavailable. Another chain, or an address the
/// record does not name: mx_bad_target. Nothing but the record decides.
function exchangeFor(chainId: number, to: Address): Address {
  try {
    const release = assertExchangeRelease({ chainId, exchange: to });
    if (chainId !== MONAD_TESTNET_ID) throw new NotAllowedError('mx_bad_target', 'chain');
    return release.address;
  } catch (e) {
    if (e instanceof NotAllowedError) throw e;
    if (e instanceof ExchangeReleaseError) {
      if (e.code === 'no_record') throw new NotAllowedError('mx_unavailable');
      throw new NotAllowedError('mx_bad_target', e.code === 'wrong_chain' ? 'chain' : 'exchange');
    }
    throw e;
  }
}

/// True only when `addr` is an exchange the record names on `chainId`. Never true while the record is empty.
export function isExchangeTarget(chainId: number, addr: Address): boolean {
  try {
    assertExchangeRelease({ chainId, exchange: addr });
    return true;
  } catch {
    return false;
  }
}

type Name = keyof typeof MX_SELECTORS;
type Decoded = { functionName: Name; args: readonly unknown[] };

/// Target (by the record), value 0, a decode against the exchange ABI, and the data must be the canonical encoding of
/// what it decodes to (no trailing bytes, no out-of-range integer, no odd offsets).
function decodeMx(call: MxCall, ctx: MxContext): Decoded {
  exchangeFor(ctx.chainId, call.to);
  if (call.value !== 0n) throw new NotAllowedError('bad_value');
  try {
    const d = decodeFunctionData({ abi: exchangeSponsoredAbi, data: call.data });
    const again = encodeFunctionData({ abi: exchangeSponsoredAbi, functionName: d.functionName, args: d.args } as never);
    if (again.toLowerCase() !== call.data.toLowerCase()) throw new Error('not canonical');
    return d as unknown as Decoded;
  } catch {
    throw new NotAllowedError('bad_selector');
  }
}

function expectFn(d: Decoded, name: Name): void {
  if (d.functionName !== name) throw new NotAllowedError('mx_bad_args', 'function');
}

function assertAmount(args: readonly unknown[]): bigint {
  const amount = args[0] as bigint;
  if (amount <= 0n) throw new NotAllowedError('mx_bad_args', 'amount');
  return amount;
}

function assertLots(args: readonly unknown[]): void {
  const n = args[1] as bigint;
  if (n <= 0n || n % MX_LOT !== 0n) throw new NotAllowedError('mx_bad_args', 'size');
}

/// approve(<exchange the deposit targets>, <the deposit's own amount>) on USDC: the only approval allowed, exactly the
/// amount the same batch deposits, never unlimited.
function assertApprove(call: MxCall, exchange: Address): bigint {
  if (!same(call.to, USDC_ADDRESS)) throw new NotAllowedError('mx_bad_approval', 'target');
  if (call.value !== 0n) throw new NotAllowedError('bad_value');
  let spender: Address;
  let amount: bigint;
  try {
    const d = decodeFunctionData({ abi: APPROVE_ABI, data: call.data });
    [spender, amount] = d.args as readonly [Address, bigint];
    if (encodeFunctionData({ abi: APPROVE_ABI, functionName: 'approve', args: [spender, amount] }).toLowerCase() !== call.data.toLowerCase()) {
      throw new Error('not canonical');
    }
  } catch {
    throw new NotAllowedError('mx_bad_approval', 'selector');
  }
  if (!same(spender, exchange)) throw new NotAllowedError('mx_bad_approval', 'spender');
  return amount;
}

function assertBatch(approveCall: MxCall, depositCall: MxCall, ctx: MxContext): void {
  // The deposit names the exchange first (record check); the approval must then match it and its amount.
  const exchange = exchangeFor(ctx.chainId, depositCall.to);
  const approved = assertApprove(approveCall, exchange);
  const d = decodeMx(depositCall, ctx);
  expectFn(d, 'deposit');
  const amount = assertAmount(d.args);
  if (approved !== amount) throw new NotAllowedError('mx_bad_approval', 'amount');
}

function assertCancel(call: MxCall, ctx: MxContext): void {
  const d = decodeMx(call, ctx);
  expectFn(d, 'cancelOrders');
  const orders = d.args[0] as readonly { maker: Address }[];
  if (orders.length !== 1) throw new NotAllowedError('mx_bad_args', 'orders');
  if (!same(orders[0].maker, ctx.safeAddress)) throw new NotAllowedError('mx_not_maker');
}

function assertSetSigner(call: MxCall, ctx: MxContext): void {
  const d = decodeMx(call, ctx);
  expectFn(d, 'setOrderSigner');
  const signer = d.args[0] as Address;
  // Revoking (the zero address) only removes signing power from the Safe's own registration, so it is sponsored as
  // plan section 4.5 says (Codex SPONSOR_MX R1). Any other key but the session's own is refused.
  if (same(signer, zeroAddress)) return;
  if (!ctx.embeddedEoa || !same(signer, ctx.embeddedEoa)) throw new NotAllowedError('mx_bad_signer');
}

function assertOne(call: MxCall, ctx: MxContext, name: 'withdraw' | 'incrementNonce' | 'mintSets' | 'mergeSets' | 'redeem'): void {
  const d = decodeMx(call, ctx);
  expectFn(d, name);
  if (name === 'withdraw') assertAmount(d.args);
  else if (name === 'mintSets' || name === 'mergeSets') assertLots(d.args);
}

// ── Sponsor-time validators, one per kind ───────────────────────────────────

type Single = MxContext & { call: MxCall };

export function assertMxDepositBatchedCalls(args: MxContext & { calls: readonly [MxCall, MxCall] }): void {
  assertBatch(args.calls[0], args.calls[1], args);
}
export function assertMxWithdrawCall(args: Single): void {
  assertOne(args.call, args, 'withdraw');
}
export function assertMxCancelCall(args: Single): void {
  assertCancel(args.call, args);
}
export function assertMxCancelAllCall(args: Single): void {
  assertOne(args.call, args, 'incrementNonce');
}
export function assertMxMintCall(args: Single): void {
  assertOne(args.call, args, 'mintSets');
}
export function assertMxMergeCall(args: Single): void {
  assertOne(args.call, args, 'mergeSets');
}
export function assertMxRedeemCall(args: Single): void {
  assertOne(args.call, args, 'redeem');
}
export function assertMxSetOrderSignerCall(args: Single): void {
  assertSetSigner(args.call, args);
}

// ── Send-time re-checks (called from assertSponsoredCallData) ───────────────

/// op=0: a single call to the exchange, dispatched by selector (the kind is not stored, only the calldata).
export function assertMxSendCall(call: MxCall, ctx: MxContext): void {
  if (call.data.length < 10) throw new NotAllowedError('bad_selector');
  const selector = call.data.slice(0, 10).toLowerCase();
  switch (selector) {
    case MX_SELECTORS.withdraw:
      return assertOne(call, ctx, 'withdraw');
    case MX_SELECTORS.cancelOrders:
      return assertCancel(call, ctx);
    case MX_SELECTORS.incrementNonce:
      return assertOne(call, ctx, 'incrementNonce');
    case MX_SELECTORS.mintSets:
      return assertOne(call, ctx, 'mintSets');
    case MX_SELECTORS.mergeSets:
      return assertOne(call, ctx, 'mergeSets');
    case MX_SELECTORS.redeem:
      return assertOne(call, ctx, 'redeem');
    case MX_SELECTORS.setOrderSigner:
      return assertSetSigner(call, ctx);
    default:
      // A bare deposit is not a sponsored kind (only the batch with its exact approval is).
      throw new NotAllowedError('bad_selector');
  }
}

/// op=1 MultiSend whose second sub-call targets the exchange: only [approve(EXCHANGE, <amount>), deposit(<amount>)].
export function assertMxSendBatched(sub0: MxCall, sub1: MxCall, ctx: MxContext): void {
  if (sub1.data.length < 10 || sub1.data.slice(0, 10).toLowerCase() !== MX_SELECTORS.deposit) {
    throw new NotAllowedError('bad_selector');
  }
  assertBatch(sub0, sub1, ctx);
}
