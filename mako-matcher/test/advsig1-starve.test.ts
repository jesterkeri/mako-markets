// Adversary pass 1 on the registered order signer (plan 6.2 "Cancels made on chain"): the per-tick quota of re-checked
// accounts is spent on accounts whose check costs nothing. An EOA that signs its own orders passes step 1 locally (no
// getCode, no getStorageAt, no multicall: test/signer-tick.test.ts "an EOA-signed order of the account needs no read at
// all"), yet each such account takes one of the SIGNER_ACCOUNTS_PER_TICK slots, which config.ts justifies only as "at
// most 4 reads" per account. Anyone can emit OrderSignerSet for itself (plan 4.5: "any account, for itself"), so a few
// cheap resting EOA orders put a real revocation behind them in the FIFO queue.
import { beforeEach, describe, expect, it } from 'vitest';
import { keccak256, toBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { SIGNER_ACCOUNTS_PER_TICK } from '../src/config';
import type { OrderTuple } from '../src/abi';
import { DOMAIN_NAME, DOMAIN_VERSION, ORDER_TYPES, orderHash } from '../src/order';
import { fresh, fund, type Harness } from './harness';
import { CHAIN_ID, EXCHANGE, NOW_MS } from './fake';
import { signWithKey, V, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
const OWNER = V.keys.safeOwnerTaker.address.toLowerCase() as Hex;
const ZERO = `0x${'0'.repeat(40)}` as Hex;
let salt = 77_000n;

const ids = async (h: Harness) => (await h.sql<{ hash: string }>('SELECT hash FROM orders ORDER BY seq')).map((r) => r.hash);
const meta = async (h: Harness, k: string) => (await h.sql<{ v: string }>('SELECT v FROM meta WHERE k = ?', k))[0]?.v ?? null;

/// An EOA with a key derived from a public label (it controls nothing) and one resting buy order it signed itself.
async function eoaOrder(h: Harness, n: number): Promise<{ account: Hex; hash: Hex }> {
  const acct = privateKeyToAccount(keccak256(toBytes(`adversary starve eoa ${n} (public label, controls nothing)`)));
  const maker = acct.address.toLowerCase() as Hex;
  const order: OrderTuple = { salt: salt++, maker, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n };
  const signature = await acct.signTypedData({
    domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: CHAIN_ID, verifyingContract: EXCHANGE },
    types: ORDER_TYPES,
    primaryType: 'Order',
    message: order,
  });
  const hash = orderHash(order, { chainId: CHAIN_ID, exchange: EXCHANGE });
  fund(h.w, order, 10n ** 9n);
  const res = await h.place({ name: 'eoa', order, signature, hash } as VecOrder);
  expect(res.status, `booking EOA ${n}`).toBe(200);
  return { account: maker, hash };
}

/// A registered Safe (one owner) with one resting buy order the owner key signed over the order hash (the registered form).
async function registered(h: Harness): Promise<VecOrder> {
  const maker = `0x5afe${'1'.padStart(36, '0')}` as Hex;
  h.w.addSafe(maker, OWNER);
  h.w.orderSigner.set(maker, OWNER);
  const order: OrderTuple = { salt: salt++, maker, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n };
  const o: VecOrder = { name: 'reg', order, signature: await signWithKey('safeOwnerTaker', order), hash: orderHash(order, { chainId: CHAIN_ID, exchange: EXCHANGE }) };
  fund(h.w, order, 10n ** 9n);
  expect((await h.place(o)).status, 'booking the registered Safe').toBe(200);
  return o;
}

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adversary pass 1: zero-cost accounts must not use up the re-check quota', () => {
  it('a revoke is applied in the first tick after its log although EOAs with resting orders emitted OrderSignerSet before it', async () => {
    const victim = await registered(h);
    // three quotas' worth of EOAs, each with a resting order of its own
    const eoas: { account: Hex; hash: Hex }[] = [];
    for (let i = 0; i < SIGNER_ACCOUNTS_PER_TICK * 3; i++) eoas.push(await eoaOrder(h, i));
    // the victim's Safe revokes its registration AFTER the EOAs' logs
    h.w.orderSigner.delete(victim.order.maker);
    h.w.block = 5010n;
    for (const e of eoas) h.w.logSigner(e.account, ZERO, 5001n);
    h.w.logSigner(victim.order.maker, ZERO, 5002n);

    const before = h.w.calls.length;
    await h.tick();
    const reads = h.w.calls.slice(before).filter((c) => c.method === 'eth_getCode' || c.method === 'eth_getStorageAt');
    // the EOA slots cost nothing, so the quota's own reason (reads) was not the limit: the whole tick made one account's reads.
    // Corrected by the main session: one supported-Safe account is 3 reads (its code and the two wallet slots), not 2; the
    // bound of 2 held on 73fdca8 only because the victim was not checked at all. Tightened to exactly the victim's 3.
    expect(reads.length).toBe(3);
    expect(reads.map((c) => c.address)).toEqual(Array(3).fill(victim.order.maker.toLowerCase()));
    // the victim's check ran in the FIRST tick (its 3 reads above; on 73fdca8 it waited behind the EOA accounts). Since the
    // rebase a failing re-check drops only on its second sighting (adversary on 5bae408), so that tick records the
    // sighting and the order goes on the next tick.
    expect(await meta(h, `signer_fail:${victim.hash}`), 'the first tick saw the revoke').not.toBeNull();
    await h.tick();
    const left = await ids(h);
    expect(left, `still on the book after the second look, queue = ${await meta(h, 'signer_pending')}`).not.toContain(victim.hash);
  });
});
