// Adversary on a841a56 (sponsor slice 3b). A mutated calldata that one validator accepts and the other refuses means
// a sponsorship that passes at sponsor time but differs at send time (or the reverse: send accepts a shape no kind
// describes). Mutates every kind's valid calldata and compares sponsor-time and send-time answers.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeFunctionData, type Address, type Hex } from 'viem';

vi.mock('server-only', () => ({}));

import { assertSponsoredCallData } from '../aa-call-allowlist';
import { MONAD_TESTNET_ID } from '../chain';
import { setExchangeReleasesForTest } from '../exchange-release-record';
import {
  assertMxCancelAllCall,
  assertMxCancelCall,
  assertMxDepositBatchedCalls,
  assertMxMergeCall,
  assertMxMintCall,
  assertMxRedeemCall,
  assertMxSetOrderSignerCall,
  assertMxWithdrawCall,
  exchangeSponsoredAbi,
} from '../exchange-call-allowlist';
import { USDC_ADDRESS } from '../usdc';
import { encodeBatchedExecuteUserOpCallData, encodeSingleExecuteUserOpCallData } from '../user-op';

const EXCHANGE = '0xe8c0000000000000000000000000000000000001' as Address;
const SAFE = '0x00000000000000000000000000000000000000aa' as Address;
const EOA = '0x2222222222222222222222222222222222222222' as Address;
const enc = (functionName: string, args: readonly unknown[]): Hex => encodeFunctionData({ abi: exchangeSponsoredAbi, functionName, args } as never);
const order = (maker: Address) => ({ salt: 1n, maker, marketId: 3n, option: 0, isBuy: true, price: 50, size: 10_000n, expiration: 1_800_000_000n, nonce: 0n });
const APPROVE_ABI = [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 's', type: 'address' }, { name: 'a', type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const;
const approve = (spender: Address, amount: bigint): Hex => encodeFunctionData({ abi: APPROVE_ABI, functionName: 'approve', args: [spender, amount] });

beforeEach(() =>
  setExchangeReleasesForTest([{ chainId: MONAD_TESTNET_ID, address: EXCHANGE, deployBlock: 1, deployTx: `0x${'11'.repeat(32)}` as Hex, sourceCommit: 't', runtimeCodeHash: `0x${'22'.repeat(32)}` as Hex }]),
);
afterEach(() => setExchangeReleasesForTest(null));

// deterministic PRNG
let s = 0x9e3779b9;
const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0), s / 2 ** 32);

function mutate(data: Hex): Hex {
  const b = Buffer.from(data.slice(2), 'hex');
  const r = rnd();
  if (r < 0.4 && b.length > 4) {
    const i = 4 + Math.floor(rnd() * (b.length - 4));
    b[i] = Math.floor(rnd() * 256);
    return `0x${b.toString('hex')}` as Hex;
  }
  if (r < 0.6) return `0x${b.toString('hex')}${'00'.repeat(1 + Math.floor(rnd() * 40))}` as Hex;
  if (r < 0.8 && b.length > 5) return `0x${b.subarray(0, b.length - 1 - Math.floor(rnd() * Math.min(31, b.length - 5))).toString('hex')}` as Hex;
  const i = 4 + Math.floor(rnd() * Math.max(1, b.length - 4));
  if (i < b.length) b[i] ^= 1 << Math.floor(rnd() * 8);
  return `0x${b.toString('hex')}` as Hex;
}

const ctx = { chainId: MONAD_TESTNET_ID, safeAddress: SAFE, embeddedEoa: EOA };
const accepts = (fn: () => unknown) => {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
};
const acceptsAsync = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
    return true;
  } catch {
    return false;
  }
};

const singles: { kind: string; valid: Hex; sponsor: (c: { to: Address; value: bigint; data: Hex }) => void }[] = [
  { kind: 'withdraw', valid: enc('withdraw', [5n]), sponsor: (call) => assertMxWithdrawCall({ ...ctx, call }) },
  { kind: 'cancel', valid: enc('cancelOrders', [[order(SAFE)]]), sponsor: (call) => assertMxCancelCall({ ...ctx, call }) },
  { kind: 'cancel_all', valid: enc('incrementNonce', []), sponsor: (call) => assertMxCancelAllCall({ ...ctx, call }) },
  { kind: 'mint', valid: enc('mintSets', [3n, 20_000n]), sponsor: (call) => assertMxMintCall({ ...ctx, call }) },
  { kind: 'merge', valid: enc('mergeSets', [3n, 20_000n]), sponsor: (call) => assertMxMergeCall({ ...ctx, call }) },
  { kind: 'redeem', valid: enc('redeem', [3n]), sponsor: (call) => assertMxRedeemCall({ ...ctx, call }) },
  { kind: 'set_order_signer', valid: enc('setOrderSigner', [EOA]), sponsor: (call) => assertMxSetOrderSignerCall({ ...ctx, call }) },
];

describe('sponsor time and send time agree on mutated calldata', () => {
  for (const { kind, valid, sponsor } of singles) {
    it(`single call ${kind}`, async () => {
      for (let i = 0; i < 400; i++) {
        const data = mutate(valid);
        const call = { to: EXCHANGE, value: 0n, data };
        const a = accepts(() => sponsor(call));
        const wrapper = encodeSingleExecuteUserOpCallData(call);
        const b = await acceptsAsync(() => assertSponsoredCallData({ chainId: MONAD_TESTNET_ID, safeAddress: SAFE, callData: wrapper, embeddedEoa: EOA }));
        // the kind's validator and send time give the same answer (a changed argument is still the kind's shape)
        expect(b, `${kind} ${data}`).toBe(a);
      }
    });
  }

  it('batched deposit', async () => {
    for (let i = 0; i < 400; i++) {
      const which = rnd() < 0.5;
      const ap = which ? mutate(approve(EXCHANGE, 7n)) : approve(EXCHANGE, 7n);
      const dp = which ? enc('deposit', [7n]) : mutate(enc('deposit', [7n]));
      const calls = [
        { to: USDC_ADDRESS, value: 0n, data: ap },
        { to: EXCHANGE, value: 0n, data: dp },
      ] as const;
      const a = accepts(() => assertMxDepositBatchedCalls({ ...ctx, calls }));
      const wrapper = encodeBatchedExecuteUserOpCallData(calls as never);
      const b = await acceptsAsync(() => assertSponsoredCallData({ chainId: MONAD_TESTNET_ID, safeAddress: SAFE, callData: wrapper }));
      expect(b, `${ap} ${dp}`).toBe(a);
      if (a) {
        expect(ap).toBe(approve(EXCHANGE, 7n));
        expect(dp).toBe(enc('deposit', [7n]));
      }
    }
  });
});
