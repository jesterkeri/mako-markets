// Adversary on 10665bf (sponsor mx kinds). Wrapper-level probes the calldata-mutation differential does not reach: the
// error-string wrapper, delegatecall and create operations aimed at the exchange, the outer value, upper-case hex,
// a registered-signer call whose session key is unknown at send time, and multi-sends that carry the exchange as the
// second call but break the [approve, deposit] shape. The sponsor-time answer for a call must never be "accept" while
// send time says "refuse" (a spent allowance and sponsorship for an operation that cannot be sent).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeFunctionData, getAddress, type Address, type Hex } from 'viem';

vi.mock('server-only', () => ({}));

import { assertSponsoredCallData } from '../aa-call-allowlist';
import { MONAD_TESTNET_ID } from '../chain';
import { setExchangeReleasesForTest } from '../exchange-release-record';
import { assertMxDepositBatchedCalls, assertMxSetOrderSignerCall, assertMxWithdrawCall, exchangeSponsoredAbi } from '../exchange-call-allowlist';
import { USDC_ADDRESS } from '../usdc';
import { encodeBatchedExecuteUserOpCallData, encodeMultiSendBytes, encodeSingleExecuteUserOpCallData } from '../user-op';
import { SAFE_CONFIG } from '../safe-config';

const EXCHANGE = '0xe8c0000000000000000000000000000000000001' as Address;
const SAFE = '0x00000000000000000000000000000000000000aa' as Address;
const EOA = '0x2222222222222222222222222222222222222222' as Address;
const rec = { chainId: MONAD_TESTNET_ID, address: EXCHANGE, deployBlock: 1, deployTx: `0x${'11'.repeat(32)}` as Hex, sourceCommit: 't', runtimeCodeHash: `0x${'22'.repeat(32)}` as Hex };
const enc = (functionName: string, args: readonly unknown[]): Hex => encodeFunctionData({ abi: exchangeSponsoredAbi, functionName, args } as never);
const APPROVE_ABI = [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 's', type: 'address' }, { name: 'a', type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const;
const approve = (spender: Address, amount: bigint): Hex => encodeFunctionData({ abi: APPROVE_ABI, functionName: 'approve', args: [spender, amount] });
const WRAPPER_ABI = [
  { type: 'function', name: 'executeUserOp', inputs: [{ name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }, { name: 'operation', type: 'uint8' }], outputs: [], stateMutability: 'nonpayable' },
  { type: 'function', name: 'executeUserOpWithErrorString', inputs: [{ name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }, { name: 'operation', type: 'uint8' }], outputs: [], stateMutability: 'nonpayable' },
] as const;
const wrap = (fn: 'executeUserOp' | 'executeUserOpWithErrorString', to: Address, value: bigint, data: Hex, op: number): Hex =>
  encodeFunctionData({ abi: WRAPPER_ABI, functionName: fn, args: [to, value, data, op] });
const refusal = (callData: Hex, embeddedEoa?: Address | null) =>
  assertSponsoredCallData({ chainId: MONAD_TESTNET_ID, safeAddress: SAFE, callData, embeddedEoa }).then(() => null, (e) => (e as { reason: string }).reason);

beforeEach(() => setExchangeReleasesForTest([rec]));
afterEach(() => setExchangeReleasesForTest(null));

describe('the exchange as the target of another wrapper operation', () => {
  const valid = [enc('withdraw', [5n]), enc('incrementNonce', []), enc('mintSets', [1n, 10_000n]), enc('redeem', [1n])];
  it('delegatecall or create aimed at the exchange is refused, for both wrapper functions', async () => {
    for (const data of valid)
      for (const fn of ['executeUserOp', 'executeUserOpWithErrorString'] as const)
        for (const op of [1, 2, 3, 255]) expect(await refusal(wrap(fn, EXCHANGE, 0n, data, op)), `${fn} op ${op}`).not.toBeNull();
  });
  it('the error-string wrapper with a plain call is accepted exactly like the plain wrapper', async () => {
    for (const data of valid) {
      expect(await refusal(wrap('executeUserOpWithErrorString', EXCHANGE, 0n, data, 0))).toBeNull();
      expect(await refusal(wrap('executeUserOp', EXCHANGE, 0n, data, 0))).toBeNull();
    }
  });
  it('outer value is refused on every exchange call', async () => {
    for (const data of valid) expect(await refusal(wrap('executeUserOp', EXCHANGE, 1n, data, 0))).toBe('bad_value');
  });
});

describe('upper-case hex', () => {
  it('whatever sponsor time accepts in upper case, send time accepts too', async () => {
    const data = enc('withdraw', [5n]);
    const variants = [data.toUpperCase().replace('0X', '0x') as Hex, ('0x' + data.slice(2, 10).toUpperCase() + data.slice(10)) as Hex, ('0x' + data.slice(2, 10) + data.slice(10).toUpperCase()) as Hex];
    for (const v of variants) {
      let sponsorOk = true;
      try {
        assertMxWithdrawCall({ chainId: MONAD_TESTNET_ID, safeAddress: SAFE, call: { to: EXCHANGE, value: 0n, data: v } });
      } catch {
        sponsorOk = false;
      }
      if (sponsorOk) expect(await refusal(encodeSingleExecuteUserOpCallData({ to: EXCHANGE, value: 0n, data: v })), v).toBeNull();
    }
  });
  it('an upper-case exchange address in a batch behaves the same at both times', async () => {
    const to = EXCHANGE.toUpperCase().replace('0X', '0x') as Address;
    const calls = [
      { to: USDC_ADDRESS, value: 0n, data: approve(EXCHANGE, 9n) },
      { to, value: 0n, data: enc('deposit', [9n]) },
    ] as const;
    let sponsorOk = true;
    try {
      assertMxDepositBatchedCalls({ chainId: MONAD_TESTNET_ID, safeAddress: SAFE, calls });
    } catch {
      sponsorOk = false;
    }
    const sendOk = (await refusal(encodeBatchedExecuteUserOpCallData(calls as never))) === null;
    expect(sendOk).toBe(sponsorOk);
  });
});

describe('registered signer at send time', () => {
  const data = enc('setOrderSigner', [EOA]);
  const w = encodeSingleExecuteUserOpCallData({ to: EXCHANGE, value: 0n, data });
  it('is refused without the session key and with another key, accepted with the session key in any case', async () => {
    expect(await refusal(w)).toBe('mx_bad_signer');
    expect(await refusal(w, null)).toBe('mx_bad_signer');
    expect(await refusal(w, '' as Address)).toBe('mx_bad_signer');
    expect(await refusal(w, '0x3333333333333333333333333333333333333333')).toBe('mx_bad_signer');
    expect(await refusal(w, SAFE)).toBe('mx_bad_signer');
    expect(await refusal(w, EOA.toUpperCase().replace('0X', '0x') as Address)).toBeNull();
    expect(await refusal(w, getAddress(EOA))).toBeNull();
  });
  it('the revoke is accepted at both times with no session key at all', async () => {
    const zero = enc('setOrderSigner', ['0x0000000000000000000000000000000000000000']);
    expect(() => assertMxSetOrderSignerCall({ chainId: MONAD_TESTNET_ID, safeAddress: SAFE, call: { to: EXCHANGE, value: 0n, data: zero } })).not.toThrow();
    expect(await refusal(encodeSingleExecuteUserOpCallData({ to: EXCHANGE, value: 0n, data: zero }))).toBeNull();
  });
});

describe('multi-sends whose second call is the exchange', () => {
  const ms = (calls: { to: Address; value: bigint; data: Hex }[]) =>
    wrap('executeUserOp', SAFE_CONFIG.multiSendCallOnly as Address, 0n, encodeFunctionData({ abi: [{ type: 'function', name: 'multiSend', inputs: [{ name: 'transactions', type: 'bytes' }], outputs: [], stateMutability: 'payable' }] as const, functionName: 'multiSend', args: [encodeMultiSendBytes(calls)] }), 1);
  const ok = [{ to: USDC_ADDRESS, value: 0n, data: approve(EXCHANGE, 7n) }, { to: EXCHANGE, value: 0n, data: enc('deposit', [7n]) }];
  it('the exact shape is accepted', async () => {
    expect(await refusal(ms(ok))).toBeNull();
  });
  it('every break of the shape is refused', async () => {
    const cases: [string, { to: Address; value: bigint; data: Hex }[]][] = [
      ['three calls', [...ok, { to: EXCHANGE, value: 0n, data: enc('incrementNonce', []) }]],
      ['one call', [ok[1]]],
      ['value on the approve', [{ ...ok[0], value: 1n }, ok[1]]],
      ['value on the deposit', [ok[0], { ...ok[1], value: 1n }]],
      ['approve for another amount', [{ ...ok[0], data: approve(EXCHANGE, 8n) }, ok[1]]],
      ['approve for another spender', [{ ...ok[0], data: approve(SAFE, 7n) }, ok[1]]],
      ['approve not on USDC', [{ ...ok[0], to: SAFE }, ok[1]]],
      ['a transfer instead of the approve', [{ to: USDC_ADDRESS, value: 0n, data: encodeFunctionData({ abi: [{ type: 'function', name: 'transfer', inputs: [{ name: 'a', type: 'address' }, { name: 'b', type: 'uint256' }], outputs: [{ type: 'bool' }], stateMutability: 'nonpayable' }] as const, functionName: 'transfer', args: [EXCHANGE, 7n] }) }, ok[1]]],
      ['withdraw as the second call', [ok[0], { ...ok[1], data: enc('withdraw', [7n]) }]],
      ['approve to the exchange as the first of two exchange calls', [{ to: EXCHANGE, value: 0n, data: enc('deposit', [7n]) }, ok[1]]],
      ['zero amounts', [{ ...ok[0], data: approve(EXCHANGE, 0n) }, { ...ok[1], data: enc('deposit', [0n]) }]],
    ];
    for (const [name, calls] of cases) expect(await refusal(ms(calls)), name).not.toBeNull();
  });
});
