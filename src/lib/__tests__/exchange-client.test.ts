// Browser side of the gas-free exchange actions: the right kind and calldata, an exact-amount approval, and nothing
// requested while the exchange release record is empty or does not name the exchange. runSponsoredRequest is stubbed.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Address } from 'viem';

const run = vi.hoisted(() => vi.fn(async () => ({ kind: 'sent' })));
vi.mock('../aa-client', () => ({ runSponsoredRequest: (...a: unknown[]) => (run as (...x: unknown[]) => unknown)(...a) }));

import { exchangeSponsoredAbi, MX_SELECTORS } from '../exchange-abi-fragments';
import {
  runExchangeCancel,
  runExchangeCancelAll,
  runExchangeDeposit,
  runExchangeMerge,
  runExchangeMint,
  runExchangeRedeem,
  runExchangeSetOrderSigner,
  runExchangeRevokeOrderSigner,
  runExchangeWithdraw,
} from '../exchange-client';
import { setExchangeReleasesForTest } from '../exchange-release-record';
import { USDC_ADDRESS } from '../usdc';

const EXCHANGE = '0xe8c0000000000000000000000000000000000001' as Address;
const SAFE = '0x00000000000000000000000000000000000000aa' as Address;
const EOA = '0x000000000000000000000000000000000000ee0a' as Address;
const base = { chainId: 10143, exchange: EXCHANGE, magicEoa: EOA };
const record = { chainId: 10143, address: EXCHANGE, deployBlock: 1, deployTx: `0x${'11'.repeat(32)}` as `0x${string}`, sourceCommit: 't', runtimeCodeHash: `0x${'22'.repeat(32)}` as `0x${string}` };

afterEach(() => {
  setExchangeReleasesForTest(null);
  run.mockClear();
});

const body = () => (run.mock.calls[0] as unknown as [Record<string, unknown>])[0] as { kind: string; call?: { to: string; value: string; data: string }; calls?: { to: string; data: string }[] };

describe('exchange client', () => {
  it('answers at once, with no request, while the record is empty, on another chain or for another exchange', async () => {
    const all = [
      () => runExchangeWithdraw({ ...base, amount: 1n }),
      () => runExchangeCancelAll(base),
      () => runExchangeDeposit({ ...base, amount: 1n }),
    ];
    for (const f of all) expect(await f()).toEqual({ kind: 'sponsor_failed', status: 0, error: 'exchange_no_record' });
    setExchangeReleasesForTest([{ ...record, chainId: 1 }]);
    expect(await runExchangeRedeem({ ...base, marketId: 1n })).toEqual({ kind: 'sponsor_failed', status: 0, error: 'exchange_wrong_chain' });
    setExchangeReleasesForTest([record]);
    expect(await runExchangeRedeem({ ...base, exchange: SAFE, marketId: 1n })).toEqual({ kind: 'sponsor_failed', status: 0, error: 'exchange_wrong_exchange' });
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ['mx_withdraw', MX_SELECTORS.withdraw, () => runExchangeWithdraw({ ...base, amount: 5n })],
    ['mx_cancel_all', MX_SELECTORS.incrementNonce, () => runExchangeCancelAll(base)],
    ['mx_mint', MX_SELECTORS.mintSets, () => runExchangeMint({ ...base, marketId: 3n, n: 10_000n })],
    ['mx_merge', MX_SELECTORS.mergeSets, () => runExchangeMerge({ ...base, marketId: 3n, n: 10_000n })],
    ['mx_redeem', MX_SELECTORS.redeem, () => runExchangeRedeem({ ...base, marketId: 3n })],
    ['mx_set_order_signer', MX_SELECTORS.setOrderSigner, () => runExchangeSetOrderSigner(base)],
    [
      'mx_cancel',
      MX_SELECTORS.cancelOrders,
      () => runExchangeCancel({ ...base, order: { salt: 1n, maker: SAFE, marketId: 3n, option: 0, isBuy: true, price: 50, size: 10_000n, expiration: 1_800_000_000n, nonce: 0n } }),
    ],
  ])('%s sends one call to the exchange with value 0', async (kind, selector, go) => {
    setExchangeReleasesForTest([record]);
    await go();
    const b = body();
    expect(b.kind).toBe(kind);
    expect(b.call).toMatchObject({ to: EXCHANGE, value: '0x0' });
    expect(b.call!.data.startsWith(selector)).toBe(true);
  });

  it('the set-order-signer call registers the session EOA', async () => {
    setExchangeReleasesForTest([record]);
    await runExchangeSetOrderSigner(base);
    expect(body().call!.data).toBe(
      (await import('viem')).encodeFunctionData({ abi: exchangeSponsoredAbi, functionName: 'setOrderSigner', args: [EOA] }),
    );
  });

  it('the revoke call is setOrderSigner(address(0)) under the same kind', async () => {
    setExchangeReleasesForTest([record]);
    await runExchangeRevokeOrderSigner(base);
    expect(body().kind).toBe('mx_set_order_signer');
    expect(body().call!.data).toBe(
      (await import('viem')).encodeFunctionData({ abi: exchangeSponsoredAbi, functionName: 'setOrderSigner', args: ['0x0000000000000000000000000000000000000000'] }),
    );
  });

  it('the deposit is [approve(exchange, amount) on USDC, deposit(amount)]', async () => {
    setExchangeReleasesForTest([record]);
    await runExchangeDeposit({ ...base, amount: 7n });
    const b = body();
    expect(b.kind).toBe('mx_deposit_batched');
    expect(b.calls!.map((c) => c.to)).toEqual([USDC_ADDRESS, EXCHANGE]);
    expect(b.calls![0].data).toBe(`0x095ea7b3${EXCHANGE.slice(2).padStart(64, '0')}${(7n).toString(16).padStart(64, '0')}`);
    expect(b.calls![1].data.startsWith(MX_SELECTORS.deposit)).toBe(true);
  });
});
