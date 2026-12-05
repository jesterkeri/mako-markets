// The tick and the registered order signer (plan 6.2 "Cancels made on chain", r31 d2 to d4): every `OrderSignerSet` log
// names an account whose resting orders are checked again as intake checks them, against the current state at the latest
// block (never the log's `signer`); a check that errors keeps the order and is retried; each account is checked at most
// once per tick; dropped orders count against no one; an order in flight is never deleted outside an outcome or release.
import { beforeEach, describe, expect, it } from 'vitest';
import { runInDurableObject } from 'cloudflare:test';
import type { Hex } from 'viem';
import { releaseInFlight } from '../src/book';
import { LOG_CHUNK_BLOCKS, MAX_LOG_CHUNKS_PER_TICK, SIGNER_ACCOUNTS_PER_TICK } from '../src/config';
import type { OrderTuple } from '../src/abi';
import { orderHash } from '../src/order';
import wrangler from '../wrangler.toml?raw';
import { fresh, fund, type Harness } from './harness';
import { EXCHANGE, NOW_MS, SAFE_PROXY_CODE } from './fake';
import { regOwner, regVec, signWithKey, V, vec, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
const OWNER = V.keys.safeOwnerTaker.address.toLowerCase() as Hex;
const STRANGER = V.keys.safeOwnerStranger.address.toLowerCase() as Hex;
const ZERO = `0x${'0'.repeat(40)}` as Hex;
let salt = 9000n;

/// A registered Safe at a made-up address with one owner, and an order its owner signed over the order hash (the
/// registered form), booked through intake.
async function regAccount(h: Harness, n: number, over: Partial<OrderTuple> = {}): Promise<VecOrder> {
  const maker = `0x5afe${n.toString(16).padStart(36, '0')}` as Hex;
  h.w.addSafe(maker, OWNER);
  h.w.orderSigner.set(maker, OWNER);
  const order: OrderTuple = { salt: salt++, maker, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...over };
  const o: VecOrder = { name: 'reg', order, signature: await signWithKey('safeOwnerTaker', order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
  fund(h.w, order, 10n ** 9n);
  expect((await h.place(o)).status, `booking ${n}`).toBe(200);
  return o;
}

const ids = async (h: Harness) => (await h.sql<{ hash: string }>('SELECT hash FROM orders ORDER BY seq')).map((r) => r.hash);
const meta = async (h: Harness, k: string) => (await h.sql<{ v: string }>('SELECT v FROM meta WHERE k = ?', k))[0]?.v ?? null;
// A failing re-check drops an order only on its second sighting, on a later tick (adversary on 5bae408): `look` runs
// the first tick and checks the order is still there, the second tick then drops it.
async function twoLooks(h: Harness, kept: string[]): Promise<void> {
  await h.tick();
  expect(await ids(h), 'nothing is dropped on the first sighting').toEqual(kept);
  await h.tick();
}
const viewsRun = (h: Harness) => h.w.inner.filter((n) => n === 'isValidOrderSignature').length;

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('an OrderSignerSet log makes the account\'s resting orders be checked again (plan 6.2)', () => {
  it('a revoke drops that account\'s registered order; another account\'s order stays', async () => {
    const a = await regAccount(h, 1);
    const b = await regAccount(h, 2);
    h.w.orderSigner.delete(a.order.maker);
    h.w.block = 5010n;
    h.w.logSigner(a.order.maker, ZERO, 5005n);
    await twoLooks(h, [a.hash, b.hash]);
    expect(await ids(h)).toEqual([b.hash]);
    expect(await meta(h, 'log_cursor')).toBe('5010');
  });

  it('the T2b and regRevoked vector orders: the revoke drops the revoked Safe\'s order, the registered one stays', async () => {
    h.w.addSafe(V.safes.safeRegMaker.address, regOwner('safeRegMaker'));
    h.w.orderSigner.set(V.safes.safeRegMaker.address.toLowerCase() as Hex, regOwner('safeRegMaker'));
    h.w.addSafe(V.safes.safeRegRevoked.address, regOwner('safeRegRevoked'));
    h.w.orderSigner.set(V.safes.safeRegRevoked.address.toLowerCase() as Hex, regOwner('safeRegRevoked'));
    const ok = regVec('regMakerSell');
    const gone = regVec('regRevokedMakerSell');
    for (const o of [ok, gone]) {
      fund(h.w, o.order);
      expect((await h.place(o)).status).toBe(200);
    }
    h.w.orderSigner.delete(V.safes.safeRegRevoked.address.toLowerCase() as Hex);
    h.w.block = 5010n;
    h.w.logSigner(V.safes.safeRegRevoked.address.toLowerCase() as Hex, ZERO, 5003n);
    await twoLooks(h, [ok.hash, gone.hash]);
    expect(await ids(h)).toEqual([ok.hash]);
  });

  it('a replacement of the key drops the order the old key signed', async () => {
    const a = await regAccount(h, 1);
    h.w.orderSigner.set(a.order.maker, STRANGER);
    h.w.block = 5010n;
    h.w.logSigner(a.order.maker, STRANGER, 5005n);
    await twoLooks(h, [a.hash]);
    expect(await ids(h)).toEqual([]);
  });

  it('the CURRENT state decides, never the log\'s signer: A to B and back to A keeps the order', async () => {
    const a = await regAccount(h, 1);
    h.w.block = 5010n;
    // the logs say the key was replaced by another and then set back; the state at the latest block is the owner again
    h.w.logSigner(a.order.maker, STRANGER, 5003n);
    h.w.logSigner(a.order.maker, OWNER, 5006n);
    await h.tick();
    expect(await ids(h)).toEqual([a.hash]);
  });

  it('and the other way: a log that names the owner while the state is revoked drops the order', async () => {
    const a = await regAccount(h, 1);
    h.w.orderSigner.delete(a.order.maker);
    h.w.block = 5010n;
    h.w.logSigner(a.order.maker, OWNER, 5006n);
    await twoLooks(h, [a.hash]);
    expect(await ids(h)).toEqual([]);
  });

  it('a Safe-form order of the account is checked too, and one that still passes stays', async () => {
    h.w.addSafe(V.safes.safeRegMaker.address, regOwner('safeRegMaker'));
    h.w.orderSigner.set(V.safes.safeRegMaker.address.toLowerCase() as Hex, regOwner('safeRegMaker'));
    const m = vec('regMakerSell'); // the Safe's own v + 4 form
    fund(h.w, m.order);
    expect((await h.place(m)).status).toBe(200);
    h.w.orderSigner.delete(V.safes.safeRegMaker.address.toLowerCase() as Hex);
    h.w.block = 5010n;
    h.w.logSigner(V.safes.safeRegMaker.address.toLowerCase() as Hex, ZERO, 5005n);
    await h.tick();
    expect(await ids(h)).toEqual([m.hash]);
    expect(viewsRun(h)).toBeGreaterThan(0);
  });

  it('an owner swap emits no log: one tick after it the order is still booked (the sweep\'s first sighting keeps it; dropped only on a second look)', async () => {
    const a = await regAccount(h, 1);
    h.w.safeOwner.set(a.order.maker, STRANGER);
    h.w.block = 5010n;
    await h.tick();
    expect(await ids(h)).toEqual([a.hash]);
  });

  it('an EOA-signed order of the account needs no read at all: it passes step 1 whatever the registry says', async () => {
    const eoa = V.keys.eoaTaker.address.toLowerCase() as Hex;
    const order: OrderTuple = { salt: salt++, maker: eoa, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n };
    const o: VecOrder = { name: 'eoa', order, signature: await signWithKey('eoaTaker', order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
    fund(h.w, order, 10n ** 9n);
    expect((await h.place(o)).status).toBe(200);
    h.w.block = 5010n;
    h.w.logSigner(eoa, OWNER, 5005n);
    const before = h.w.calls.length;
    await h.tick();
    expect(await ids(h)).toEqual([o.hash]);
    const after = h.w.calls.slice(before).map((c) => c.method + (c.name ? `:${c.name}` : ''));
    expect(after.some((c) => c === 'eth_getCode' || c === 'eth_getStorageAt'), after.join(',')).toBe(false);
    expect(viewsRun(h)).toBe(0);
  });

  it('an account with no resting order costs no read and queues nothing', async () => {
    const a = await regAccount(h, 1);
    const stranger = `0x${'77'.repeat(20)}` as Hex;
    h.w.block = 5010n;
    h.w.logSigner(stranger, OWNER, 5005n);
    const before = h.w.calls.length;
    await h.tick();
    // the sweep re-checks `a` (it has a registered order; adversary on 5bae408), never the stranger
    const reads = h.w.calls.slice(before).filter((c) => c.method === 'eth_getCode' || c.method === 'eth_getStorageAt');
    expect(reads.map((c) => c.address)).not.toContain(stranger);
    expect(await meta(h, 'signer_pending') ?? '').not.toContain(stranger);
    expect(await ids(h)).toEqual([a.hash]);
  });
});

describe('logs of accounts with no order cannot crowd out a real one', () => {
  it('a flood of OrderSignerSet logs from strangers does not delay the re-check of an account that has an order', async () => {
    const a = await regAccount(h, 1);
    h.w.orderSigner.delete(a.order.maker);
    h.w.block = 5010n;
    for (let i = 0; i < SIGNER_ACCOUNTS_PER_TICK * 2; i++) h.w.logSigner(`0x${(0xdead0000 + i).toString(16).padStart(40, '0')}` as Hex, OWNER, 5001n + BigInt(i % 4));
    h.w.logSigner(a.order.maker, ZERO, 5009n);
    await twoLooks(h, [a.hash]);
    expect(await ids(h)).toEqual([]);
  });
});

describe('each account at most once per tick, and a check that errors keeps the order', () => {
  it('three logs of one account in one tick give ONE check of each of its orders', async () => {
    const a = await regAccount(h, 1);
    const a2 = await regAccount(h, 1, { price: 30 });
    h.w.block = 5010n;
    h.w.logSigner(a.order.maker, STRANGER, 5002n);
    h.w.logSigner(a.order.maker, ZERO, 5004n);
    h.w.logSigner(a.order.maker, OWNER, 5006n);
    await h.tick();
    expect(viewsRun(h)).toBe(2);
    expect(await ids(h)).toEqual([a.hash, a2.hash]);
  });

  it('logs spread over several chunks of one tick still give one check', async () => {
    const a = await regAccount(h, 1);
    h.w.block = 5000n + BigInt(LOG_CHUNK_BLOCKS) * 3n;
    h.w.logSigner(a.order.maker, OWNER, 5010n);
    h.w.logSigner(a.order.maker, OWNER, 5000n + BigInt(LOG_CHUNK_BLOCKS) + 10n);
    h.w.logSigner(a.order.maker, OWNER, 5000n + BigInt(LOG_CHUNK_BLOCKS) * 2n + 10n);
    await h.tick();
    expect(viewsRun(h)).toBe(1);
  });

  it('an RPC failure keeps the order and retries the account next tick, though the cursor has moved on', async () => {
    const a = await regAccount(h, 1);
    h.w.orderSigner.delete(a.order.maker);
    h.w.block = 5010n;
    h.w.logSigner(a.order.maker, ZERO, 5005n);
    h.w.fail = (method, name) => (method === 'eth_call' && name === 'aggregate3' ? 'down' : null);
    await h.tick();
    expect(await ids(h)).toEqual([a.hash]);
    expect(await meta(h, 'log_cursor')).toBe('5010');
    expect(await meta(h, 'signer_pending')).toBe(a.order.maker);
    expect((await h.alerts()).map((x) => x.code)).toContain('signer_recheck_failed');
    h.w.fail = null;
    await twoLooks(h, [a.hash]);
    expect(await ids(h)).toEqual([]);
    expect(await meta(h, 'signer_pending')).toBeNull();
  });

  it('a check that answers with a revert (not false) keeps the order too', async () => {
    const a = await regAccount(h, 1);
    h.w.orderSigner.delete(a.order.maker);
    h.w.block = 5010n;
    h.w.logSigner(a.order.maker, ZERO, 5005n);
    h.w.revert = { isValidOrderSignature: 'InsufficientGas' };
    await h.tick();
    expect(await ids(h)).toEqual([a.hash]);
    expect(await meta(h, 'signer_pending')).toBe(a.order.maker);
    h.w.revert = {};
    await twoLooks(h, [a.hash]);
    expect(await ids(h)).toEqual([]);
  });

  it('an account whose check keeps failing is retried behind the others, so it never starves them', async () => {
    const failing: VecOrder[] = [];
    for (let i = 1; i <= SIGNER_ACCOUNTS_PER_TICK; i++) failing.push(await regAccount(h, i));
    const good = await regAccount(h, SIGNER_ACCOUNTS_PER_TICK + 1);
    for (const o of [...failing, good]) h.w.orderSigner.delete(o.order.maker);
    h.w.block = 5010n;
    for (const o of [...failing, good]) h.w.logSigner(o.order.maker, ZERO, 5004n);
    const broken = new Set(failing.map((o) => o.order.maker));
    h.w.hooks = async (method, params) => (method === 'eth_getCode' && broken.has(String(params[0]).toLowerCase() as Hex) ? { error: { code: -32000, message: 'down' } } : null);
    await h.tick(); // the first SIGNER_ACCOUNTS_PER_TICK accounts are exactly the failing ones
    expect(await ids(h)).toHaveLength(failing.length + 1);
    await h.tick(); // the one not reached is first now: its first sighting
    expect(await ids(h)).toHaveLength(failing.length + 1);
    await h.tick(); // its second look, though the failing accounts were retried twice
    expect(await ids(h)).toEqual(failing.map((o) => o.hash));
    h.w.hooks = null;
    await twoLooks(h, failing.map((o) => o.hash));
    expect(await ids(h)).toEqual([]);
  });

  it('is never counted against the maker: nothing reaches the settler and no alert names it', async () => {
    const a = await regAccount(h, 1);
    h.w.orderSigner.delete(a.order.maker);
    h.w.block = 5010n;
    h.w.logSigner(a.order.maker, ZERO, 5005n);
    await twoLooks(h, [a.hash]);
    expect(await ids(h)).toEqual([]);
    expect(h.settled).toEqual([]);
    expect((await h.alerts()).filter((x) => x.detail.includes(a.order.maker))).toEqual([]);
  });
});

describe('an order in flight is never deleted by a recheck', () => {
  it('it is flagged and goes when its match is released, and is not matched again meanwhile', async () => {
    const a = await regAccount(h, 1);
    await h.sql(`UPDATE orders SET in_flight = ? WHERE hash = ?`, NOW_MS, a.hash);
    h.w.orderSigner.delete(a.order.maker);
    h.w.block = 5010n;
    h.w.logSigner(a.order.maker, ZERO, 5005n);
    await h.tick();
    expect(await h.sql('SELECT hash, remove_at_release FROM orders'), 'first sighting: kept, not flagged').toEqual([{ hash: a.hash, remove_at_release: 0 }]);
    await h.tick();
    expect(await h.sql('SELECT hash, remove_at_release FROM orders')).toEqual([{ hash: a.hash, remove_at_release: 1 }]);
    await runInDurableObject(h.stub, (_i, state) => releaseInFlight(state.storage.sql, [a.hash], NOW_MS));
    expect(await ids(h)).toEqual([]);
  });
});

describe('the tick stays inside its budget', () => {
  it('at most SIGNER_ACCOUNTS_PER_TICK accounts are checked in a tick, the rest on the next, and every read counts', async () => {
    const limit = Number(/^subrequests\s*=\s*(\d+)/m.exec(wrangler)?.[1]);
    expect(limit).toBe(50);
    const n = SIGNER_ACCOUNTS_PER_TICK + 3;
    const made: VecOrder[] = [];
    for (let i = 1; i <= n; i++) made.push(await regAccount(h, i));
    for (const o of made) h.w.orderSigner.delete(o.order.maker);
    // the worst tick: every log chunk the tick may read, a log for every account, all in the last chunk
    h.w.block = 5000n + BigInt(LOG_CHUNK_BLOCKS * MAX_LOG_CHUNKS_PER_TICK);
    for (const o of made) h.w.logSigner(o.order.maker, ZERO, h.w.block - 1n);
    let settlerReads = 0;
    for (const k of ['refusedToday', 'refusalsSince', 'held', 'settle'] as const) {
      const inner = h.deps[k] as (...a: unknown[]) => Promise<unknown>;
      (h.deps as unknown as Record<string, unknown>)[k] = async (...a: unknown[]) => {
        settlerReads++;
        return inner(...a);
      };
    }
    // every tick until the book is empty stays inside the limit; each tick checks at most SIGNER_ACCOUNTS_PER_TICK
    // accounts and an order goes on its second look, so n accounts need 2n / SIGNER_ACCOUNTS_PER_TICK ticks, rounded up
    const ticks = Math.ceil((2 * n) / SIGNER_ACCOUNTS_PER_TICK);
    for (let t = 0; t < ticks; t++) {
      const before = h.w.calls.length;
      settlerReads = 0;
      await h.tick();
      const used = h.w.calls.length - before + settlerReads;
      expect(used, `subrequests in tick ${t + 1} (limit ${limit})`).toBeLessThanOrEqual(limit);
      if (t === 0) {
        expect(await ids(h), 'nothing is dropped on the first sighting').toHaveLength(n);
        expect(viewsRun(h)).toBe(SIGNER_ACCOUNTS_PER_TICK);
      }
    }
    expect(await ids(h)).toEqual([]);
    expect(await meta(h, 'signer_pending')).toBeNull();
  });

  it('an emptied book clears the queue', async () => {
    const a = await regAccount(h, 1);
    h.w.block = 5010n;
    h.w.logSigner(a.order.maker, OWNER, 5005n);
    h.w.fail = (method, name) => (method === 'eth_call' && name === 'aggregate3' ? 'down' : null);
    await h.tick();
    expect(await meta(h, 'signer_pending')).toBe(a.order.maker);
    await h.sql('DELETE FROM orders');
    await h.tick();
    expect(await meta(h, 'signer_pending')).toBeNull();
  });
});

describe('the log itself', () => {
  it('an OrderSignerSet log that does not decode stops the read: the cursor never moves past it', async () => {
    const a = await regAccount(h, 1);
    h.w.block = 5050n;
    h.w.logSigner(a.order.maker, OWNER, 5020n);
    const last = h.w.logs[h.w.logs.length - 1];
    last.topics = last.topics.slice(0, 2); // the indexed `signer` topic is missing
    await h.tick();
    expect(await meta(h, 'log_cursor')).toBe('5000');
    expect(await ids(h)).toEqual([a.hash]);
    expect((await h.alerts()).map((x) => x.code)).toContain('log_read_failed');
  });

  it('the cursor and the account queue move together: a chunk that fails later leaves the earlier one counted once', async () => {
    const a = await regAccount(h, 1);
    h.w.block = 5000n + BigInt(LOG_CHUNK_BLOCKS) * 2n;
    h.w.logSigner(a.order.maker, OWNER, 5010n);
    h.w.hooks = async (method, params) => {
      if (method === 'eth_getLogs' && BigInt((params[0] as { fromBlock: string }).fromBlock) > 5000n + BigInt(LOG_CHUNK_BLOCKS)) return { error: { code: -32000, message: 'down' } };
      return null;
    };
    await h.tick();
    expect(await meta(h, 'log_cursor')).toBe((5000n + BigInt(LOG_CHUNK_BLOCKS)).toString());
    expect(await ids(h)).toEqual([a.hash]);
  });
});

void SAFE_PROXY_CODE;
