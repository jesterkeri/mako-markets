// Gas-free actions on Mako's own order-book exchange (plan OFFCHAIN_MATCHING_PLAN section 6.4, 4.5). The exchange
// address comes only from the exchange release record; the test injects one for chain 10143.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeFunctionData, maxUint256, toFunctionSelector, type Address, type Hex } from 'viem';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('server-only', () => ({}));

import { assertSponsoredCallData, NotAllowedError } from '../aa-call-allowlist';
import { MONAD_TESTNET_ID } from '../chain';
import { setExchangeReleasesForTest } from '../exchange-release-record';
import { MAKO_ADDRESS } from '../contract';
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
  MX_SELECTORS,
  MX_SIGNATURES,
} from '../exchange-call-allowlist';
import { USDC_ADDRESS } from '../usdc';
import { encodeBatchedExecuteUserOpCallData, encodeSingleExecuteUserOpCallData } from '../user-op';

const CHAIN = MONAD_TESTNET_ID;
const EXCHANGE = '0xe8c0000000000000000000000000000000000001' as Address;
const OTHER_EXCHANGE = '0xe8c0000000000000000000000000000000000002' as Address;
const SAFE = '0x00000000000000000000000000000000000000aa' as Address;
const OTHER = '0x00000000000000000000000000000000000000bb' as Address;
const EOA = '0x2222222222222222222222222222222222222222' as Address;
const record = (chainId: number, address: Address) => ({
  chainId,
  address,
  deployBlock: 1,
  deployTx: `0x${'11'.repeat(32)}` as Hex,
  sourceCommit: 'test',
  runtimeCodeHash: `0x${'22'.repeat(32)}` as Hex,
});

beforeEach(() => setExchangeReleasesForTest([record(CHAIN, EXCHANGE)]));
afterEach(() => setExchangeReleasesForTest(null));

const enc = (functionName: string, args: readonly unknown[]): Hex =>
  encodeFunctionData({ abi: exchangeSponsoredAbi, functionName, args } as never);
const order = (maker: Address) => ({ salt: 1n, maker, marketId: 3n, option: 0, isBuy: true, price: 50, size: 10_000n, expiration: 1_800_000_000n, nonce: 0n });
const APPROVE_ABI = [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 's', type: 'address' }, { name: 'a', type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const;
const approve = (spender: Address, amount: bigint): Hex => encodeFunctionData({ abi: APPROVE_ABI, functionName: 'approve', args: [spender, amount] });

const call = (data: Hex, to: Address = EXCHANGE, value = 0n) => ({ to, value, data });
const ctx: { chainId: number; safeAddress: Address; embeddedEoa: Address | null } = { chainId: CHAIN, safeAddress: SAFE, embeddedEoa: EOA };
const reasonOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof NotAllowedError ? e.reason : `threw ${String(e)}`;
  }
};

describe('selectors are the compiled contract', () => {
  it('match the signatures and the vendored cancelOrders selector', () => {
    for (const k of Object.keys(MX_SIGNATURES) as (keyof typeof MX_SIGNATURES)[]) {
      expect(toFunctionSelector(MX_SIGNATURES[k])).toBe(MX_SELECTORS[k]);
    }
    const vendored = JSON.parse(readFileSync(join(__dirname, 'fixtures/exchange/order-abi.json'), 'utf8'));
    expect(MX_SELECTORS.cancelOrders).toBe(vendored.functions.cancelOrders.selector);
    expect(MX_SIGNATURES.cancelOrders).toBe(vendored.functions.cancelOrders.signature);
  });
});

type Case = {
  kind: string;
  run: (c: ReturnType<typeof call>, over?: Partial<typeof ctx>) => void;
  ok: Hex;
  bad: [string, Hex, string][];
};
const sized = (fn: 'mintSets' | 'mergeSets') =>
  [
    ['another function', enc('withdraw', [1n]), 'mx_bad_args'],
    ['size 0', enc(fn, [3n, 0n]), 'mx_bad_args'],
    ['size not a whole lot', enc(fn, [3n, 10_001n]), 'mx_bad_args'],
    ['garbage calldata', '0xdeadbeef' as Hex, 'bad_selector'],
    ['trailing bytes', (enc(fn, [3n, 10_000n]) + '00') as Hex, 'bad_selector'],
  ] as [string, Hex, string][];

const cases: Case[] = [
  {
    kind: 'mx_withdraw',
    run: (c, o) => assertMxWithdrawCall({ ...ctx, ...o, call: c }),
    ok: enc('withdraw', [1n]),
    bad: [
      ['amount 0', enc('withdraw', [0n]), 'mx_bad_args'],
      ['a deposit instead', enc('deposit', [1n]), 'mx_bad_args'],
      ['trailing bytes', (enc('withdraw', [1n]) + 'ff') as Hex, 'bad_selector'],
      ['another selector', enc('incrementNonce', []), 'mx_bad_args'],
    ],
  },
  {
    kind: 'mx_cancel',
    run: (c, o) => assertMxCancelCall({ ...ctx, ...o, call: c }),
    ok: enc('cancelOrders', [[order(SAFE)]]),
    bad: [
      ['maker is not the Safe', enc('cancelOrders', [[order(OTHER)]]), 'mx_not_maker'],
      ['maker is the embedded EOA, not the Safe', enc('cancelOrders', [[order(EOA)]]), 'mx_not_maker'],
      ['two orders', enc('cancelOrders', [[order(SAFE), order(SAFE)]]), 'mx_bad_args'],
      ['no orders', enc('cancelOrders', [[]]), 'mx_bad_args'],
      ['cancel-all instead', enc('incrementNonce', []), 'mx_bad_args'],
    ],
  },
  {
    kind: 'mx_cancel_all',
    run: (c, o) => assertMxCancelAllCall({ ...ctx, ...o, call: c }),
    ok: enc('incrementNonce', []),
    bad: [
      ['trailing bytes', (enc('incrementNonce', []) + '00') as Hex, 'bad_selector'],
      ['a withdraw instead', enc('withdraw', [1n]), 'mx_bad_args'],
    ],
  },
  { kind: 'mx_mint', run: (c, o) => assertMxMintCall({ ...ctx, ...o, call: c }), ok: enc('mintSets', [3n, 10_000n]), bad: sized('mintSets') },
  { kind: 'mx_merge', run: (c, o) => assertMxMergeCall({ ...ctx, ...o, call: c }), ok: enc('mergeSets', [3n, 20_000n]), bad: sized('mergeSets') },
  {
    kind: 'mx_redeem',
    run: (c, o) => assertMxRedeemCall({ ...ctx, ...o, call: c }),
    ok: enc('redeem', [3n]),
    bad: [
      ['a mint instead', enc('mintSets', [3n, 10_000n]), 'mx_bad_args'],
      ['trailing bytes', (enc('redeem', [3n]) + '00') as Hex, 'bad_selector'],
    ],
  },
  {
    kind: 'mx_set_order_signer',
    run: (c, o) => assertMxSetOrderSignerCall({ ...ctx, ...o, call: c }),
    ok: enc('setOrderSigner', [EOA]),
    bad: [
      ['a signer that is not the session EOA', enc('setOrderSigner', [OTHER]), 'mx_bad_signer'],
      ['the Safe itself as signer', enc('setOrderSigner', [SAFE]), 'mx_bad_signer'],
      ['another function', enc('incrementNonce', []), 'mx_bad_args'],
    ],
  },
];

describe.each(cases)('$kind', ({ run, ok, bad }) => {
  it('accepts exactly its shape, address case-insensitively', () => {
    expect(reasonOf(() => run(call(ok)))).toBeNull();
    expect(reasonOf(() => run(call(ok, EXCHANGE.toLowerCase() as Address)))).toBeNull();
  });
  it.each(bad)('refuses %s', (_, data, reason) => {
    expect(reasonOf(() => run(call(data)))).toBe(reason);
  });
  it('refuses another target, a non-zero value, another chain', () => {
    expect(reasonOf(() => run(call(ok, MAKO_ADDRESS)))).toBe('mx_bad_target');
    expect(reasonOf(() => run(call(ok, OTHER_EXCHANGE)))).toBe('mx_bad_target');
    expect(reasonOf(() => run(call(ok, EXCHANGE, 1n)))).toBe('bad_value');
    expect(reasonOf(() => run(call(ok), { chainId: 1 }))).toBe('mx_bad_target');
  });
  it('is refused while the release record is empty', () => {
    setExchangeReleasesForTest([]);
    expect(reasonOf(() => run(call(ok)))).toBe('mx_unavailable');
  });
  it('is refused when the record names only another chain', () => {
    setExchangeReleasesForTest([record(1, EXCHANGE)]);
    expect(reasonOf(() => run(call(ok)))).toBe('mx_bad_target');
  });
});

describe('mx_set_order_signer may revoke (plan 4.5; Codex SPONSOR_MX R1, which reversed the earlier refusal)', () => {
  const ZERO = '0x0000000000000000000000000000000000000000' as Address;
  it('accepts setOrderSigner(address(0)) at sponsor time, with or without a recorded EOA', () => {
    expect(reasonOf(() => assertMxSetOrderSignerCall({ ...ctx, call: call(enc('setOrderSigner', [ZERO])) }))).toBeNull();
    expect(reasonOf(() => assertMxSetOrderSignerCall({ ...ctx, embeddedEoa: null, call: call(enc('setOrderSigner', [ZERO])) }))).toBeNull();
  });
  it('still refuses an unrelated non-zero key, the Safe, a value or another exchange', () => {
    expect(reasonOf(() => assertMxSetOrderSignerCall({ ...ctx, call: call(enc('setOrderSigner', [OTHER])) }))).toBe('mx_bad_signer');
    expect(reasonOf(() => assertMxSetOrderSignerCall({ ...ctx, call: call(enc('setOrderSigner', [SAFE])) }))).toBe('mx_bad_signer');
    expect(reasonOf(() => assertMxSetOrderSignerCall({ ...ctx, call: call(enc('setOrderSigner', [ZERO]), EXCHANGE, 1n) }))).toBe('bad_value');
    expect(reasonOf(() => assertMxSetOrderSignerCall({ ...ctx, call: call(enc('setOrderSigner', [ZERO]), OTHER_EXCHANGE) }))).toBe('mx_bad_target');
  });
});

describe('mx_set_order_signer needs a recorded EOA', () => {
  it('is refused when the session has none', () => {
    expect(reasonOf(() => assertMxSetOrderSignerCall({ ...ctx, embeddedEoa: null, call: call(enc('setOrderSigner', [EOA])) }))).toBe('mx_bad_signer');
    expect(reasonOf(() => assertMxSetOrderSignerCall({ chainId: CHAIN, safeAddress: SAFE, call: call(enc('setOrderSigner', [EOA])) }))).toBe('mx_bad_signer');
  });
  it('compares the EOA case-insensitively', () => {
    expect(reasonOf(() => assertMxSetOrderSignerCall({ ...ctx, embeddedEoa: EOA.toUpperCase().replace('0X', '0x') as Address, call: call(enc('setOrderSigner', [EOA])) }))).toBeNull();
  });
});

describe('mx_deposit_batched', () => {
  const ok = [call(approve(EXCHANGE, 5_000_000n), USDC_ADDRESS), call(enc('deposit', [5_000_000n]))] as const;
  const run = (calls: readonly [ReturnType<typeof call>, ReturnType<typeof call>], over: Partial<typeof ctx> = {}) =>
    reasonOf(() => assertMxDepositBatchedCalls({ ...ctx, ...over, calls }));

  it('accepts exactly [approve(EXCHANGE, amount) on USDC, deposit(same amount)]', () => {
    expect(run(ok)).toBeNull();
  });
  it.each([
    ['reversed order', [ok[1], ok[0]], 'mx_bad_target'],
    ['an unlimited approval', [call(approve(EXCHANGE, maxUint256), USDC_ADDRESS), ok[1]], 'mx_bad_approval'],
    ['an approval above the deposit', [call(approve(EXCHANGE, 5_000_001n), USDC_ADDRESS), ok[1]], 'mx_bad_approval'],
    ['an approval below the deposit', [call(approve(EXCHANGE, 4_999_999n), USDC_ADDRESS), ok[1]], 'mx_bad_approval'],
    ['approve to another spender (Pools)', [call(approve(MAKO_ADDRESS, 5_000_000n), USDC_ADDRESS), ok[1]], 'mx_bad_approval'],
    ['approve to the Safe', [call(approve(SAFE, 5_000_000n), USDC_ADDRESS), ok[1]], 'mx_bad_approval'],
    ['approve on a token other than USDC', [call(approve(EXCHANGE, 5_000_000n), MAKO_ADDRESS), ok[1]], 'mx_bad_approval'],
    ['approve with non-zero value', [call(approve(EXCHANGE, 5_000_000n), USDC_ADDRESS, 1n), ok[1]], 'bad_value'],
    ['approve calldata with trailing bytes', [call((approve(EXCHANGE, 5_000_000n) + '00') as Hex, USDC_ADDRESS), ok[1]], 'mx_bad_approval'],
    ['a transfer instead of approve', [call(('0xa9059cbb' + '00'.repeat(64)) as Hex, USDC_ADDRESS), ok[1]], 'mx_bad_approval'],
    ['deposit amount 0 (approve 0)', [call(approve(EXCHANGE, 0n), USDC_ADDRESS), call(enc('deposit', [0n]))], 'mx_bad_args'],
    ['a withdraw as the second call', [ok[0], call(enc('withdraw', [5_000_000n]))], 'mx_bad_args'],
    ['deposit with non-zero value', [ok[0], call(enc('deposit', [5_000_000n]), EXCHANGE, 1n)], 'bad_value'],
    ['deposit to another contract', [ok[0], call(enc('deposit', [5_000_000n]), MAKO_ADDRESS)], 'mx_bad_target'],
  ] as const)('refuses %s', (_, calls, reason) => {
    expect(run(calls as unknown as typeof ok)).toBe(reason);
  });
  it('refuses an approval to an exchange other than the one deposited to', () => {
    setExchangeReleasesForTest([record(CHAIN, EXCHANGE), record(CHAIN, OTHER_EXCHANGE)]);
    expect(run([call(approve(OTHER_EXCHANGE, 5_000_000n), USDC_ADDRESS), ok[1]])).toBe('mx_bad_approval');
    expect(run(ok)).toBeNull();
  });
  it('refuses with an empty record, a wrong-chain record and another chain', () => {
    setExchangeReleasesForTest([]);
    expect(run(ok)).toBe('mx_unavailable');
    setExchangeReleasesForTest([record(1, EXCHANGE)]);
    expect(run(ok)).toBe('mx_bad_target');
    setExchangeReleasesForTest([record(CHAIN, EXCHANGE)]);
    expect(run(ok, { chainId: 1 })).toBe('mx_bad_target');
  });
});

describe('send-time re-check (assertSponsoredCallData)', () => {
  const single = (data: Hex, to: Address = EXCHANGE, value = 0n) => encodeSingleExecuteUserOpCallData({ to, value, data });
  const send = (callData: Hex, over: { safeAddress?: Address; embeddedEoa?: Address | null; chainId?: number } = {}) =>
    assertSponsoredCallData({ chainId: CHAIN, safeAddress: SAFE, callData, embeddedEoa: EOA, ...over }).then(
      () => null,
      (e: unknown) => (e instanceof NotAllowedError ? e.reason : `threw ${String(e)}`),
    );

  it.each(cases.map((c) => [c.kind, c.ok] as const))('accepts %s and refuses it once the record is empty', async (_, ok) => {
    expect(await send(single(ok))).toBeNull();
    setExchangeReleasesForTest([]);
    expect(await send(single(ok))).toBe('bad_to');
  });
  it('refuses a bare deposit (only the batch with its approval is a kind)', async () => {
    expect(await send(single(enc('deposit', [1n])))).toBe('bad_selector');
  });
  it('refuses a cancel whose maker is not the Safe, and a signer that is not the row EOA', async () => {
    expect(await send(single(enc('cancelOrders', [[order(OTHER)]])))).toBe('mx_not_maker');
    expect(await send(single(enc('setOrderSigner', [OTHER])))).toBe('mx_bad_signer');
    expect(await send(single(enc('setOrderSigner', [EOA])), { embeddedEoa: null })).toBe('mx_bad_signer');
  });
  it('accepts the revoke at send time and agrees with sponsor time (Codex SPONSOR_MX R1)', async () => {
    const zero = enc('setOrderSigner', ['0x0000000000000000000000000000000000000000']);
    expect(await send(single(zero))).toBeNull();
    expect(await send(single(zero), { embeddedEoa: null })).toBeNull();
    expect(await send(single(zero, EXCHANGE, 1n))).toBe('bad_value');
  });
  it('refuses a non-zero value and a wrong chain', async () => {
    expect(await send(single(enc('incrementNonce', []), EXCHANGE, 1n))).toBe('bad_value');
    expect(await send(single(enc('incrementNonce', [])), { chainId: 1 })).toBe('bad_to');
  });
  it('accepts the batched deposit and refuses a wrong amount', async () => {
    const batch = (approved: bigint, deposited: bigint) =>
      encodeBatchedExecuteUserOpCallData([call(approve(EXCHANGE, approved), USDC_ADDRESS), call(enc('deposit', [deposited]))]);
    expect(await send(batch(7n, 7n))).toBeNull();
    expect(await send(batch(8n, 7n))).toBe('mx_bad_approval');
    setExchangeReleasesForTest([]);
    expect(await send(batch(7n, 7n))).toBe('bad_multisend_target');
  });
});
