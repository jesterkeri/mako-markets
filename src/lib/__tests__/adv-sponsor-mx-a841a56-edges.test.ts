// Adversary on a841a56 (sponsor slice 3b). Edge probes: two exchanges in the record, reversed or cross-exchange
// batches at send time, an exchange named only for another chain, empty cancel arrays, and the block list.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeFunctionData, type Address, type Hex } from 'viem';

vi.mock('server-only', () => ({}));

import { assertSponsoredCallData } from '../aa-call-allowlist';
import { MONAD_TESTNET_ID } from '../chain';
import { setExchangeReleasesForTest } from '../exchange-release-record';
import { assertMxCancelCall, assertMxDepositBatchedCalls, exchangeSponsoredAbi } from '../exchange-call-allowlist';
import { isProtocolRecipient } from '../protocol-recipients';
import { USDC_ADDRESS } from '../usdc';
import { encodeBatchedExecuteUserOpCallData, encodeSingleExecuteUserOpCallData } from '../user-op';

const A = '0xe8c0000000000000000000000000000000000001' as Address;
const B = '0xe8c0000000000000000000000000000000000002' as Address;
const SAFE = '0x00000000000000000000000000000000000000aa' as Address;
const rec = (chainId: number, address: Address) => ({ chainId, address, deployBlock: 1, deployTx: `0x${'11'.repeat(32)}` as Hex, sourceCommit: 't', runtimeCodeHash: `0x${'22'.repeat(32)}` as Hex });
const enc = (functionName: string, args: readonly unknown[]): Hex => encodeFunctionData({ abi: exchangeSponsoredAbi, functionName, args } as never);
const APPROVE_ABI = [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 's', type: 'address' }, { name: 'a', type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const;
const approve = (spender: Address, amount: bigint): Hex => encodeFunctionData({ abi: APPROVE_ABI, functionName: 'approve', args: [spender, amount] });
const order = (maker: Address) => ({ salt: 1n, maker, marketId: 3n, option: 0, isBuy: true, price: 50, size: 10_000n, expiration: 1_800_000_000n, nonce: 0n });
const refusal = async (callData: Hex) => assertSponsoredCallData({ chainId: MONAD_TESTNET_ID, safeAddress: SAFE, callData }).then(() => null, (e) => (e as { reason: string }).reason);

afterEach(() => setExchangeReleasesForTest(null));

describe('two exchanges in the record', () => {
  it('a deposit to B with an approval for A is refused at sponsor time and at send time', async () => {
    setExchangeReleasesForTest([rec(MONAD_TESTNET_ID, A), rec(MONAD_TESTNET_ID, B)]);
    const calls = [
      { to: USDC_ADDRESS, value: 0n, data: approve(A, 5n) },
      { to: B, value: 0n, data: enc('deposit', [5n]) },
    ] as const;
    expect(() => assertMxDepositBatchedCalls({ chainId: MONAD_TESTNET_ID, safeAddress: SAFE, calls })).toThrow();
    expect(await refusal(encodeBatchedExecuteUserOpCallData(calls as never))).not.toBeNull();
  });
  it('both are on the USDC block list', () => {
    setExchangeReleasesForTest([rec(MONAD_TESTNET_ID, A), rec(1, B)]);
    expect(isProtocolRecipient(A)).toBe(true);
    expect(isProtocolRecipient(B)).toBe(true);
    expect(isProtocolRecipient(B.toUpperCase().replace('0X', '0x'))).toBe(true);
  });
});

describe('send time', () => {
  it('a reversed batch [deposit, approve] is refused', async () => {
    setExchangeReleasesForTest([rec(MONAD_TESTNET_ID, A)]);
    const calls = [
      { to: A, value: 0n, data: enc('deposit', [5n]) },
      { to: USDC_ADDRESS, value: 0n, data: approve(A, 5n) },
    ] as const;
    expect(await refusal(encodeBatchedExecuteUserOpCallData(calls as never))).not.toBeNull();
  });
  it('a record for another chain refuses a single exchange call', async () => {
    setExchangeReleasesForTest([rec(1, A)]);
    expect(await refusal(encodeSingleExecuteUserOpCallData({ to: A, value: 0n, data: enc('incrementNonce', []) }))).toBe('bad_to');
  });
  it('an empty record refuses a single exchange call', async () => {
    setExchangeReleasesForTest([]);
    expect(await refusal(encodeSingleExecuteUserOpCallData({ to: A, value: 0n, data: enc('incrementNonce', []) }))).toBe('bad_to');
  });
  it('a bare deposit is refused', async () => {
    setExchangeReleasesForTest([rec(MONAD_TESTNET_ID, A)]);
    expect(await refusal(encodeSingleExecuteUserOpCallData({ to: A, value: 0n, data: enc('deposit', [5n]) }))).not.toBeNull();
  });
  it('value on a withdraw is refused', async () => {
    setExchangeReleasesForTest([rec(MONAD_TESTNET_ID, A)]);
    expect(await refusal(encodeSingleExecuteUserOpCallData({ to: A, value: 1n, data: enc('withdraw', [5n]) }))).toBe('bad_value');
  });
});

describe('cancel', () => {
  it('an empty orders array and two orders are refused', () => {
    setExchangeReleasesForTest([rec(MONAD_TESTNET_ID, A)]);
    const ctx = { chainId: MONAD_TESTNET_ID, safeAddress: SAFE };
    expect(() => assertMxCancelCall({ ...ctx, call: { to: A, value: 0n, data: enc('cancelOrders', [[]]) } })).toThrow();
    expect(() => assertMxCancelCall({ ...ctx, call: { to: A, value: 0n, data: enc('cancelOrders', [[order(SAFE), order(SAFE)]]) } })).toThrow();
    expect(() => assertMxCancelCall({ ...ctx, call: { to: A, value: 0n, data: enc('cancelOrders', [[order(SAFE.toUpperCase().replace('0X', '0x') as Address)]]) } })).not.toThrow();
  });
});
