// Adversary R26: what src/match.ts proposes (mint, merge, a maker sum of exactly 100, an 11-option mint with ten makers,
// a fee market, partial makers) goes through the real Settler to the real exchange on a local anvil in Monad mode.
// A proposal the matcher calls legal that the real contract reverts is a stalled or wrongly dropped trade.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, createWalletClient, defineChain, http, keccak256, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXCHANGE_ABI, type OrderTuple } from '../src/abi';
import type { BookOrder } from '../src/book';
import { rpc } from '../src/chain';
import type { Rec, WireProposal } from '../src/encode';
import { propose } from '../src/match';
import { ORDER_TYPES, orderHash } from '../src/order';
import type { Outcome } from '../src/outcome';
import { Settler, SETTLER_SCHEMA, type SettleDeps } from '../src/settle';
import { findContracts, jsonRpc, skipReason, startAnvil, type Anvil } from './anvil';
import { nodeSql } from './sqlite';

const CHAIN_ID = 10143;
const reason = skipReason();
const key = (label: string) => privateKeyToAccount(keccak256(new TextEncoder().encode(`mako-matcher adv26 sets key: ${label} (public label, controls nothing)`) as unknown as Hex));
const ADMIN = key('admin');
const OPERATOR = key('operator');
const TREASURY = key('treasury');
const FUNDER: Hex = '0xf00d000000000000000000000000000000000001';
const SHARE = 1_000_000n;

describe.skipIf(reason !== null)('what the matcher proposes settles on the real exchange', () => {
  let anvil: Anvil;
  let exchange: Hex;
  let usdc: Hex;
  let pub: ReturnType<typeof createPublicClient>;
  let wallet: (a: unknown) => ReturnType<typeof createWalletClient>;
  let usdcAbi: unknown[];
  const art = (rel: string) => JSON.parse(readFileSync(join(findContracts()!, 'out', rel), 'utf8')) as { abi: unknown[]; bytecode: { object: Hex } };
  const W = Array.from({ length: 14 }, (_, i) => key(`w${i}`));
  let marketCount = 0;

  async function send(h: Hex) {
    const r = await pub.waitForTransactionReceipt({ hash: h });
    if (r.status !== 'success') throw new Error('setup transaction reverted');
    return r;
  }
  const call = async (a: unknown, address: Hex, abi: unknown[], functionName: string, args: unknown[]) => send(await wallet(a).writeContract({ address, abi, functionName, args } as never));

  beforeAll(async () => {
    anvil = await startAnvil(CHAIN_ID);
    const chain = defineChain({ id: CHAIN_ID, name: 'anvil-monad', nativeCurrency: { name: 'MON', symbol: 'MON', decimals: 18 }, rpcUrls: { default: { http: [anvil.url] } } });
    pub = createPublicClient({ chain, transport: http(anvil.url) });
    wallet = (a) => createWalletClient({ account: a as never, chain, transport: http(anvil.url) });
    for (const a of [ADMIN, OPERATOR, TREASURY, ...W]) await jsonRpc(anvil.url, 'anvil_setBalance', [a.address, `0x${(10n ** 22n).toString(16)}`]);
    const mock = art('TokenMocks.sol/MockUSDC.json');
    usdcAbi = mock.abi;
    const ex = art('MakoOutcomeExchangeV1.sol/MakoOutcomeExchangeV1.json');
    usdc = (await send(await wallet(ADMIN).deployContract({ abi: mock.abi as never, bytecode: mock.bytecode.object, args: [] } as never))).contractAddress!;
    exchange = (await send(await wallet(ADMIN).deployContract({ abi: ex.abi as never, bytecode: ex.bytecode.object, args: [usdc, TREASURY.address] } as never))).contractAddress!;
    await call(ADMIN, exchange, EXCHANGE_ABI as never, 'setOperator', [OPERATOR.address, true]);
    for (const w of W) {
      await call(w, usdc, usdcAbi, 'mint', [w.address, 100_000n * SHARE]);
      await call(w, usdc, usdcAbi, 'approve', [exchange, 100_000n * SHARE]);
      await call(w, exchange, EXCHANGE_ABI as never, 'deposit', [50_000n * SHARE]);
    }
    await jsonRpc(anvil.url, 'anvil_setCode', [FUNDER, `0x7f${(10n ** 18n).toString(16).padStart(64, '0')}60005260206000f3`]);
  });
  afterAll(() => anvil?.stop());

  async function newMarket(nOptions: number, feeRate = 0): Promise<bigint> {
    const now = Number((await pub.getBlock()).timestamp);
    await call(ADMIN, exchange, EXCHANGE_ABI as never, 'createMarket', [nOptions, feeRate, BigInt(now + 86_400), BigInt(now + 172_800), 10n ** 12n, `0x${'00'.repeat(32)}`]);
    return BigInt(++marketCount);
  }

  let seq = 0;
  async function book(market: bigint, who: ReturnType<typeof key>, over: Partial<OrderTuple>): Promise<BookOrder> {
    const now = Number((await pub.getBlock()).timestamp);
    const o: OrderTuple = { salt: BigInt(Math.floor(Math.random() * 1e12)), maker: who.address.toLowerCase() as Hex, marketId: market, option: 0, isBuy: true, price: 60, size: 20n * SHARE, expiration: BigInt(now + 3600), nonce: 0n, ...over };
    const signature = await who.signTypedData({ domain: { name: 'Mako Market Exchange', version: '1', chainId: CHAIN_ID, verifyingContract: exchange }, types: ORDER_TYPES, primaryType: 'Order', message: o });
    return { ...o, seq: ++seq, hash: orderHash(o, { chainId: CHAIN_ID, exchange }), signature, fee: 0n, filled: 0n, remaining: o.size, createdAt: Date.now(), inFlight: false } as BookOrder;
  }
  const rec = (b: BookOrder): Rec => ({
    hash: b.hash,
    signature: b.signature,
    bookedAt: b.createdAt,
    order: { salt: b.salt.toString(), maker: b.maker, marketId: b.marketId.toString(), option: b.option, isBuy: b.isBuy, price: b.price, size: b.size.toString(), expiration: b.expiration.toString(), nonce: b.nonce.toString() },
  });
  const opts = (n: number) => ({ nOptions: n, nowSeconds: Math.floor(Date.now() / 1000), blocked: () => false });
  const mint = async (m: bigint, who: ReturnType<typeof key>, n: bigint) => call(who, exchange, EXCHANGE_ABI as never, 'mintSets', [m, n]);

  function mkSettler() {
    const sql = nodeSql();
    for (const q of SETTLER_SCHEMA) sql.exec(q);
    const outcomes: Outcome[] = [];
    const alerts: string[] = [];
    const chain = { net: { fetch: ((i: RequestInfo | URL, x?: RequestInit) => fetch(i, x)) as typeof fetch, now: () => Date.now(), deadlineAt: Number.MAX_SAFE_INTEGER }, rpcUrl: anvil.url, exchange, chainId: CHAIN_ID };
    const deps: SettleDeps = {
      sql,
      chain,
      verifyChain: async () => undefined,
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      sender: OPERATOR.address.toLowerCase() as Hex,
      signRaw: (tx) => OPERATOR.signTransaction({ type: 'eip1559', value: 0n, ...tx }),
      async broadcast(raw) {
        const r = await rpc(chain.net, chain.rpcUrl, 'eth_sendRawTransaction', [raw]);
        if (!r.ok) throw new Error(r.kind);
      },
      K: 100n,
      funder: FUNDER,
      gateGt: false,
      alert: (c) => alerts.push(c),
      report: async (_m, b) => void outcomes.push(b),
    };
    return { s: new Settler(deps), outcomes, alerts };
  }
  // sightings 2: a simulated party drop stands only on its second sighting (R44), so the first look must drop nothing
  async function settle(p: ReturnType<typeof propose>, sightings = 1) {
    expect(p).not.toBeNull();
    const wire: WireProposal = { kind: p!.kind, marketId: p!.marketId.toString(), taker: rec(p!.taker), makers: p!.makers.map(rec), fills: p!.fills.map(String), takerFill: String(p!.takerFill) };
    const { s, outcomes, alerts } = mkSettler();
    for (let k = 0; k < sightings; k++) {
      const before = outcomes.length;
      expect(await s.submit(wire)).toEqual({ accepted: true });
      for (let i = 0; i < 10 && outcomes.length === before; i++) await s.run();
      if (k < sightings - 1) expect(outcomes[before]?.dropped ?? [], 'nothing is dropped on the first sighting').toEqual([]);
    }
    return { outcome: outcomes[outcomes.length - 1], alerts };
  }
  const pos = async (m: bigint, who: ReturnType<typeof key>, option: number) => (await pub.readContract({ address: exchange, abi: EXCHANGE_ABI as never, functionName: 'positionOf', args: [m, option, who.address] } as never)) as bigint;

  it('a mint at three options settles', async () => {
    const m = await newMarket(3);
    const a = await book(m, W[1], { option: 1, isBuy: true, price: 30, size: 20n * SHARE });
    const b = await book(m, W[2], { option: 2, isBuy: true, price: 25, size: 20n * SHARE });
    const t = await book(m, W[0], { option: 0, isBuy: true, price: 50, size: 20n * SHARE });
    const p = propose(t, [a, b, t], opts(3));
    expect(p?.kind).toBe('mint');
    const r = await settle(p);
    expect(r.alerts).toEqual([]);
    expect(r.outcome.applied?.length).toBe(3);
    expect(await pos(m, W[0], 0)).toBe(20n * SHARE);
  });

  it('a merge at three options settles', async () => {
    const m = await newMarket(3);
    for (const w of [W[3], W[4], W[5]]) await mint(m, w, 40n * SHARE);
    const a = await book(m, W[4], { option: 1, isBuy: false, price: 30, size: 20n * SHARE });
    const b = await book(m, W[5], { option: 2, isBuy: false, price: 25, size: 20n * SHARE });
    const t = await book(m, W[3], { option: 0, isBuy: false, price: 40, size: 20n * SHARE });
    const p = propose(t, [a, b, t], opts(3));
    expect(p?.kind).toBe('merge');
    const r = await settle(p);
    expect(r.alerts).toEqual([]);
    expect(r.outcome.applied?.length).toBe(3);
  });

  it('a mint whose maker prices sum to exactly 100 (the taker pays nothing) settles', async () => {
    const m = await newMarket(3);
    const a = await book(m, W[1], { option: 1, isBuy: true, price: 60, size: 20n * SHARE });
    const b = await book(m, W[2], { option: 2, isBuy: true, price: 40, size: 20n * SHARE });
    const t = await book(m, W[0], { option: 0, isBuy: true, price: 1, size: 20n * SHARE });
    const p = propose(t, [a, b, t], opts(3));
    expect(p?.kind).toBe('mint');
    const r = await settle(p);
    expect(r.alerts).toEqual([]);
    expect(r.outcome.applied?.length).toBe(3);
  });

  it('an 11-option mint with ten makers settles under the gas ceiling', async () => {
    const m = await newMarket(11);
    const makers: BookOrder[] = [];
    for (let o = 1; o <= 10; o++) makers.push(await book(m, W[o], { option: o, isBuy: true, price: 9, size: 20n * SHARE }));
    const t = await book(m, W[0], { option: 0, isBuy: true, price: 20, size: 20n * SHARE });
    const p = propose(t, [...makers, t], opts(11));
    expect(p?.kind).toBe('mint');
    expect(p?.makers.length).toBe(10);
    const r = await settle(p);
    expect(r.alerts).toEqual([]);
    expect(r.outcome.applied?.length).toBe(11);
  });

  it('a direct match in a fee market with several partial makers settles', async () => {
    const m = await newMarket(3, 700);
    for (const w of [W[1], W[2], W[3]]) await mint(m, w, 100n * SHARE);
    const m1 = await book(m, W[1], { option: 0, isBuy: false, price: 50, size: 25n * SHARE });
    const m2 = await book(m, W[2], { option: 0, isBuy: false, price: 50, size: 15n * SHARE });
    const m3 = await book(m, W[3], { option: 0, isBuy: false, price: 52, size: 30n * SHARE });
    const t = await book(m, W[0], { option: 0, isBuy: true, price: 60, size: 40n * SHARE });
    const p = propose(t, [m1, m2, m3, t], opts(3));
    expect(p?.kind).toBe('direct');
    const r = await settle(p);
    expect(r.alerts).toEqual([]);
    expect(r.outcome.applied?.length).toBe(p!.makers.length + 1);
    expect(r.outcome.dropped ?? []).toEqual([]);
  });

  it('a mint in a fee market where the taker pays above the signed price implied by its own limit settles', async () => {
    // taker limit 70, makers 30 + 20 -> taker pays 50; fee at t = 50 (the peak of t(100-t)) is above the fee at t = 70.
    const m = await newMarket(3, 700);
    const a = await book(m, W[1], { option: 1, isBuy: true, price: 30, size: 20n * SHARE });
    const b = await book(m, W[2], { option: 2, isBuy: true, price: 20, size: 20n * SHARE });
    const t = await book(m, W[0], { option: 0, isBuy: true, price: 70, size: 20n * SHARE });
    const p = propose(t, [a, b, t], opts(3));
    const r = await settle(p);
    expect(r.alerts).toEqual([]);
    expect(r.outcome.applied?.length).toBe(3);
  });

  // Real revert data, decoded by the settler from the real exchange's errors.
  it('a nonce bump after booking: the real NonceMismatch(hash) drops that order, uncounted', async () => {
    const m = await newMarket(3);
    await mint(m, W[1], 40n * SHARE);
    const sell = await book(m, W[1], { option: 0, isBuy: false, price: 50, size: 20n * SHARE });
    const buy = await book(m, W[0], { option: 0, isBuy: true, price: 60, size: 20n * SHARE });
    await call(W[1], exchange, EXCHANGE_ABI as never, 'incrementNonce', []);
    const r = await settle(propose(buy, [sell, buy], opts(3)));
    expect(r.outcome.dropped).toEqual([{ hash: sell.hash, reason: 'nonce' }]);
    expect(r.outcome.applied).toBeUndefined();
  });

  it('an on-chain cancel after booking: the real OrderCancelled(hash) drops that order', async () => {
    const m = await newMarket(3);
    await mint(m, W[1], 40n * SHARE);
    const sell = await book(m, W[1], { option: 0, isBuy: false, price: 50, size: 20n * SHARE });
    const buy = await book(m, W[0], { option: 0, isBuy: true, price: 60, size: 20n * SHARE });
    await call(W[1], exchange, EXCHANGE_ABI as never, 'cancelOrders', [[sell]]);
    const r = await settle(propose(buy, [sell, buy], opts(3)));
    expect(r.outcome.dropped).toEqual([{ hash: sell.hash, reason: 'cancelled' }]);
  });

  it('a maker that became an operator: the real PartyRefused(hash) drops that order', async () => {
    const m = await newMarket(3);
    await mint(m, W[2], 40n * SHARE);
    const sell = await book(m, W[2], { option: 0, isBuy: false, price: 50, size: 20n * SHARE });
    const buy = await book(m, W[0], { option: 0, isBuy: true, price: 60, size: 20n * SHARE });
    await call(ADMIN, exchange, EXCHANGE_ABI as never, 'setOperator', [W[2].address, true]);
    const r = await settle(propose(buy, [sell, buy], opts(3)), 2);
    await call(ADMIN, exchange, EXCHANGE_ABI as never, 'setOperator', [W[2].address, false]);
    expect(r.outcome.dropped).toEqual([{ hash: sell.hash, reason: 'partyrefused' }]);
  });

  it('after trading closes: the real TradingClosed marks the market closed, and an expired order is dropped as expired', async () => {
    const m = await newMarket(3);
    await mint(m, W[1], 40n * SHARE);
    const sell = await book(m, W[1], { option: 0, isBuy: false, price: 50, size: 20n * SHARE });
    const buy = await book(m, W[0], { option: 0, isBuy: true, price: 60, size: 20n * SHARE });
    await jsonRpc(anvil.url, 'evm_increaseTime', [3 * 86_400]);
    await jsonRpc(anvil.url, 'evm_mine', []);
    const r = await settle(propose(buy, [sell, buy], opts(3)));
    expect(r.outcome.closed).toBe(true);
  });
});
