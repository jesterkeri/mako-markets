// /api/aa/sponsor for the Mako order-book exchange kinds (plan section 6.4): wiring, refusal while the release record
// is empty, and the limit bucket each kind counts against. Only the edges are mocked; route and validators are real.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeFunctionData, type Address, type Hex } from 'viem';

vi.mock('server-only', () => ({}));

const mocks = vi.hoisted(() => ({
  getUserSession: vi.fn(),
  selectFromUserSafes: vi.fn(),
  loadInFlightForSafe: vi.fn(),
  insertPending: vi.fn(),
  incrementOrReject: vi.fn(),
  decrementForRefund: vi.fn(),
  buildSponsoredUserOp: vi.fn(),
  SponsorExitNotReady: class SponsorExitNotReady extends Error {},
}));

vi.mock('@/lib/csrf', () => ({ checkSameOrigin: () => ({ ok: true }) }));
vi.mock('@/lib/user-session', () => ({ getUserSession: () => mocks.getUserSession() }));
vi.mock('@/db/client', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: () => mocks.selectFromUserSafes() }) }) }) },
}));
vi.mock('@/lib/aa-pending-user-ops', () => ({
  loadInFlightForSafe: (a: unknown) => mocks.loadInFlightForSafe(a),
  insertPending: (a: unknown) => mocks.insertPending(a),
}));
vi.mock('@/lib/aa-sponsor-limits', () => ({
  incrementOrReject: (a: unknown) => mocks.incrementOrReject(a),
  decrementForRefund: (a: unknown) => mocks.decrementForRefund(a),
  SponsorExitNotReady: mocks.SponsorExitNotReady,
}));
vi.mock('@/lib/user-op', async (importActual) => ({ ...(await importActual<typeof import('../user-op')>()), buildSponsoredUserOp: (a: unknown) => mocks.buildSponsoredUserOp(a) }));

import { POST } from '../../app/api/aa/sponsor/route';
import { exchangeSponsoredAbi } from '../exchange-abi-fragments';
import { setExchangeReleasesForTest } from '../exchange-release-record';
import { USDC_ADDRESS } from '../usdc';

const EXCHANGE = '0xe8c0000000000000000000000000000000000001' as Address;
const SAFE = '0x1111111111111111111111111111111111111111' as Address;
const MAGIC_EOA = '0x2222222222222222222222222222222222222222' as Address;
const OTHER = '0x3333333333333333333333333333333333333333' as Address;
const release = { chainId: 10143, address: EXCHANGE, deployBlock: 1, deployTx: `0x${'11'.repeat(32)}` as Hex, sourceCommit: 't', runtimeCodeHash: `0x${'22'.repeat(32)}` as Hex };

const enc = (functionName: string, args: readonly unknown[]): Hex => encodeFunctionData({ abi: exchangeSponsoredAbi, functionName, args } as never);
const order = (maker: Address) => ({ salt: 1n, maker, marketId: 3n, option: 0, isBuy: true, price: 50, size: 10_000n, expiration: 1_800_000_000n, nonce: 0n });
const approve = encodeFunctionData({
  abi: [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 's', type: 'address' }, { name: 'a', type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const,
  functionName: 'approve',
  args: [EXCHANGE, 5_000_000n],
});
const one = (kind: string, data: Hex, to: Address = EXCHANGE) => ({ kind, chainId: 10143, call: { to, value: '0x0', data } });
const mkReq = (body: unknown) =>
  new Request('http://localhost/api/aa/sponsor', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost', 'x-mako-eoa': MAGIC_EOA },
    body: JSON.stringify(body),
  });

function happy(): void {
  setExchangeReleasesForTest([release]);
  mocks.getUserSession.mockResolvedValue({ userId: 'user-1', email: 'a@b.com', magicEoa: MAGIC_EOA, sessionId: 's-1' });
  mocks.selectFromUserSafes.mockResolvedValue([{ safeAddress: SAFE }]);
  mocks.loadInFlightForSafe.mockResolvedValue(null);
  // The increment's day is a past one, as if the request crossed UTC midnight: a refund must name it (Codex SPONSOR_MX R1 F1).
  mocks.incrementOrReject.mockResolvedValue({ kind: 'within_cap', count: 1, day: '2026-12-04' });
  mocks.buildSponsoredUserOp.mockResolvedValue({
    userOp: {
      sender: SAFE, nonce: '0x0', initCode: '0x', callData: '0xdeadbeef', callGasLimit: '0x1', verificationGasLimit: '0x1',
      preVerificationGas: '0x1', maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1', paymaster: '0x3333333333333333333333333333333333333333',
      paymasterVerificationGasLimit: '0x1', paymasterPostOpGasLimit: '0x1', paymasterData: '0x',
    },
    safeOpHash: ('0x' + 'aa'.repeat(32)) as Hex,
    userOpHash: ('0x' + 'bb'.repeat(32)) as Hex,
    validAfter: 0n,
    validUntil: 0xffffffffffffn,
  });
  mocks.insertPending.mockResolvedValue({ kind: 'inserted', id: '00000000-0000-0000-0000-000000000001', expiresAt: new Date(Date.now() + 300_000) });
}

afterEach(() => {
  setExchangeReleasesForTest(null);
  vi.clearAllMocks();
});

const requests: [string, 'exit' | 'general', unknown][] = [
  ['mx_withdraw', 'exit', one('mx_withdraw', enc('withdraw', [1_000_000n]))],
  ['mx_cancel_all', 'exit', one('mx_cancel_all', enc('incrementNonce', []))],
  ['mx_cancel', 'general', one('mx_cancel', enc('cancelOrders', [[order(SAFE)]]))],
  ['mx_mint', 'general', one('mx_mint', enc('mintSets', [3n, 10_000n]))],
  ['mx_merge', 'general', one('mx_merge', enc('mergeSets', [3n, 10_000n]))],
  ['mx_redeem', 'general', one('mx_redeem', enc('redeem', [3n]))],
  ['mx_set_order_signer', 'general', one('mx_set_order_signer', enc('setOrderSigner', [MAGIC_EOA]))],
  [
    'mx_deposit_batched',
    'general',
    { kind: 'mx_deposit_batched', chainId: 10143, calls: [{ to: USDC_ADDRESS, value: '0x0', data: approve }, { to: EXCHANGE, value: '0x0', data: enc('deposit', [5_000_000n]) }] },
  ],
];

describe('/api/aa/sponsor exchange kinds', () => {
  it.each(requests)('%s builds the op and counts in the %s bucket', async (_, bucket, body) => {
    happy();
    const res = await POST(mkReq(body));
    expect(res.status).toBe(200);
    expect(mocks.buildSponsoredUserOp).toHaveBeenCalledTimes(1);
    expect(mocks.incrementOrReject).toHaveBeenCalledWith({ userId: 'user-1', chainId: 10143, bucket });
  });

  it.each(requests)('%s is refused with 503 mx_unavailable while the release record is empty, nothing built or counted', async (_, __, body) => {
    happy();
    setExchangeReleasesForTest([]);
    const res = await POST(mkReq(body));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'NOT_ALLOWED', reason: 'mx_unavailable' });
    expect(mocks.buildSponsoredUserOp).not.toHaveBeenCalled();
    expect(mocks.incrementOrReject).not.toHaveBeenCalled();
  });

  it('a record naming another chain refuses with 403 mx_bad_target', async () => {
    happy();
    setExchangeReleasesForTest([{ ...release, chainId: 1 }]);
    const res = await POST(mkReq(one('mx_cancel_all', enc('incrementNonce', []))));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'NOT_ALLOWED', reason: 'mx_bad_target' });
    expect(mocks.incrementOrReject).not.toHaveBeenCalled();
  });

  it.each([
    ['a cancel whose maker is not the Safe', one('mx_cancel', enc('cancelOrders', [[order(OTHER)]])), 'mx_not_maker'],
    ['a signer that is not the session EOA', one('mx_set_order_signer', enc('setOrderSigner', [OTHER])), 'mx_bad_signer'],
    ['a withdraw sent under the cancel-all kind', one('mx_cancel_all', enc('withdraw', [1n])), 'mx_bad_args'],
    ['a call to another contract', one('mx_withdraw', enc('withdraw', [1n]), OTHER), 'mx_bad_target'],
  ])('refuses %s with 403, nothing counted', async (_, body, reason) => {
    happy();
    const res = await POST(mkReq(body));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'NOT_ALLOWED', reason });
    expect(mocks.incrementOrReject).not.toHaveBeenCalled();
  });

  it('an exit operation over its cap answers 429 and builds nothing', async () => {
    happy();
    mocks.incrementOrReject.mockResolvedValue({ kind: 'cap_exceeded', count: 5 });
    const res = await POST(mkReq(one('mx_withdraw', enc('withdraw', [1n]))));
    expect(res.status).toBe(429);
    expect(mocks.buildSponsoredUserOp).not.toHaveBeenCalled();
  });

  it.each([
    ['mx_cancel_all', 'exit', one('mx_cancel_all', enc('incrementNonce', []))],
    ['mx_mint', 'general', one('mx_mint', enc('mintSets', [3n, 10_000n]))],
  ] as const)('a failed pre-RPC build of %s refunds the %s bucket', async (_, bucket, body) => {
    happy();
    mocks.buildSponsoredUserOp.mockRejectedValue(new Error('user-op: safeAddress mismatch'));
    await POST(mkReq(body));
    expect(mocks.decrementForRefund).toHaveBeenCalledWith({ userId: 'user-1', chainId: 10143, bucket, day: '2026-12-04' });
  });

  it('before migration 0021 an exit operation answers 503 mx_unavailable and builds nothing (Codex SPONSOR_MX R1 F2)', async () => {
    happy();
    mocks.incrementOrReject.mockRejectedValue(new mocks.SponsorExitNotReady());
    const res = await POST(mkReq(one('mx_withdraw', enc('withdraw', [1n]))));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'NOT_ALLOWED', reason: 'mx_unavailable' });
    expect(mocks.buildSponsoredUserOp).not.toHaveBeenCalled();
    expect(mocks.decrementForRefund).not.toHaveBeenCalled();
  });

  it('losing the pending-row race refunds the bucket the kind counted in', async () => {
    happy();
    mocks.insertPending.mockResolvedValue({ kind: 'conflict' });
    await POST(mkReq(one('mx_withdraw', enc('withdraw', [1n]))));
    expect(mocks.decrementForRefund).toHaveBeenCalledWith({ userId: 'user-1', chainId: 10143, bucket: 'exit', day: '2026-12-04' });
  });
});
