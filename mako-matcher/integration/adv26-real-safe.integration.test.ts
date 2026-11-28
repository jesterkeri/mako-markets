// Adversary R26: the settler against REAL Safe v1.4.1 proxies (real singleton, real factory, real Safe4337Module code from
// mako-contracts test/vectors/safe-v1.4.1, the vectors' own initializers) on a local anvil in Monad mode with the real
// exchange. The shipped integration test only has EOA parties, so the settler's check-frame allowlist (plan 4.6) has
// never met a real Safe trace. If the real trace shows code outside {proxy, singleton, handler, ecrecover}, every Safe
// order is dropped as unsupported_wallet and email accounts can never trade.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, createWalletClient, defineChain, hashMessage, hashTypedData, http, keccak256, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXCHANGE_ABI, type OrderTuple } from '../src/abi';
import { rpc } from '../src/chain';
import type { Rec, WireProposal } from '../src/encode';
import { orderHash } from '../src/order';
import type { Outcome } from '../src/outcome';
import { Settler, SETTLER_SCHEMA, type SettleDeps } from '../src/settle';
import vectors from '../data/order-abi.json';
import { findContracts, jsonRpc, skipReason, startAnvil, type Anvil } from './anvil';
import { nodeSql } from './sqlite';

const CHAIN_ID = 10143;
const reason = skipReason();
const key = (label: string) => privateKeyToAccount(keccak256(new TextEncoder().encode(`mako-matcher adv26 key: ${label} (public label, controls nothing)`) as unknown as Hex));
const ADMIN = key('admin');
const OPERATOR = key('operator');
const TREASURY = key('treasury');
const FUNDER: Hex = '0xf00d000000000000000000000000000000000001';
const SHARE = 1_000_000n;
const V = vectors as unknown as {
  keys: Record<string, { privateKey: Hex }>;
  safes: Record<string, { address: Hex; owner: string; factory: Hex; singleton: Hex; fallbackHandler: Hex; saltNonce: string; initializer: Hex }>;
};

describe.skipIf(reason !== null)('the settler against real Safe proxies (anvil, Monad mode)', () => {
  let anvil: Anvil;
  let exchange: Hex;
  let usdc: Hex;
  let pub: ReturnType<typeof createPublicClient>;
  let wallet: (a: unknown) => ReturnType<typeof createWalletClient>;
  let usdcAbi: unknown[];
  const art = (rel: string) => JSON.parse(readFileSync(join(findContracts()!, 'out', rel), 'utf8')) as { abi: unknown[]; bytecode: { object: Hex } };
  const hexOf = (n: string) => readFileSync(join(findContracts()!, 'test', 'vectors', 'safe-v1.4.1', n), 'utf8').trim();
  const safe = (n: string) => V.safes[n].address;

  async function send(h: Hex) {
    const r = await pub.waitForTransactionReceipt({ hash: h });
    if (r.status !== 'success') throw new Error('setup transaction reverted');
    return r;
  }

  beforeAll(async () => {
    anvil = await startAnvil(CHAIN_ID);
    const chain = defineChain({ id: CHAIN_ID, name: 'anvil-monad', nativeCurrency: { name: 'MON', symbol: 'MON', decimals: 18 }, rpcUrls: { default: { http: [anvil.url] } } });
    pub = createPublicClient({ chain, transport: http(anvil.url) });
    wallet = (a) => createWalletClient({ account: a as never, chain, transport: http(anvil.url) });
    for (const a of [ADMIN.address, OPERATOR.address, TREASURY.address, safe('safeTaker'), safe('safeMaker1')]) await jsonRpc(anvil.url, 'anvil_setBalance', [a, `0x${(10n ** 22n).toString(16)}`]);
    const s = V.safes.safeTaker;
    await jsonRpc(anvil.url, 'anvil_setCode', [s.singleton, hexOf('Safe.hex')]);
    await jsonRpc(anvil.url, 'anvil_setCode', [s.factory, hexOf('SafeProxyFactory.hex')]);
    await jsonRpc(anvil.url, 'anvil_setCode', [s.fallbackHandler, hexOf('Safe4337Module.hex')]);
    const fAbi = parseAbi(['function createProxyWithNonce(address,bytes,uint256) returns (address)']);
    for (const n of ['safeTaker', 'safeMaker1']) {
      const v = V.safes[n];
      await send(await wallet(ADMIN).writeContract({ address: v.factory, abi: fAbi, functionName: 'createProxyWithNonce', args: [v.singleton, v.initializer, BigInt(v.saltNonce)] } as never));
      const code = await pub.getCode({ address: v.address });
      if (!code || code === '0x') throw new Error(`the factory did not deploy ${n} at the vector's address`);
    }
    const mock = art('TokenMocks.sol/MockUSDC.json');
    usdcAbi = mock.abi;
    const ex = art('MakoOutcomeExchangeV1.sol/MakoOutcomeExchangeV1.json');
    usdc = (await send(await wallet(ADMIN).deployContract({ abi: mock.abi as never, bytecode: mock.bytecode.object, args: [] } as never))).contractAddress!;
    exchange = (await send(await wallet(ADMIN).deployContract({ abi: ex.abi as never, bytecode: ex.bytecode.object, args: [usdc, TREASURY.address] } as never))).contractAddress!;
    const now = Number((await pub.getBlock()).timestamp);
    const call = async (a: unknown, address: Hex, abi: unknown[], functionName: string, args: unknown[]) => send(await wallet(a).writeContract({ address, abi, functionName, args } as never));
    await call(ADMIN, exchange, EXCHANGE_ABI as never, 'setOperator', [OPERATOR.address, true]);
    await call(ADMIN, exchange, EXCHANGE_ABI as never, 'createMarket', [3, 0, BigInt(now + 86_400), BigInt(now + 172_800), 10n ** 12n, `0x${'00'.repeat(32)}`]);
    for (const n of ['safeTaker', 'safeMaker1']) {
      const a = safe(n);
      await jsonRpc(anvil.url, 'anvil_impersonateAccount', [a]);
      await call(a, usdc, usdcAbi, 'mint', [a, 1000n * SHARE]);
      await call(a, usdc, usdcAbi, 'approve', [exchange, 1000n * SHARE]);
      await call(a, exchange, EXCHANGE_ABI as never, 'deposit', [1000n * SHARE]);
    }
    await call(safe('safeMaker1'), exchange, EXCHANGE_ABI as never, 'mintSets', [1n, 100n * SHARE]);
    await jsonRpc(anvil.url, 'anvil_setCode', [FUNDER, `0x7f${(10n ** 18n).toString(16).padStart(64, '0')}60005260206000f3`]);
  });

  afterAll(() => anvil?.stop());

  /// A Safe-form order: the owner signs the SafeMessage hash of the real order hash, with v + 4 (plan 4.2).
  async function safeOrder(name: 'safeTaker' | 'safeMaker1', over: Partial<OrderTuple>): Promise<Rec> {
    const now = Number((await pub.getBlock()).timestamp);
    const maker = safe(name);
    const o: OrderTuple = { salt: BigInt(Math.floor(Math.random() * 1e9)), maker, marketId: 1n, option: 0, isBuy: true, price: 60, size: 20n * SHARE, expiration: BigInt(now + 3600), nonce: 0n, ...over };
    const hash = orderHash(o, { chainId: CHAIN_ID, exchange });
    const owner = privateKeyToAccount(V.keys[V.safes[name].owner].privateKey);
    const msg = hashTypedData({ domain: { chainId: CHAIN_ID, verifyingContract: maker }, types: { SafeMessage: [{ name: 'message', type: 'bytes' }] }, primaryType: 'SafeMessage', message: { message: hash } });
    const raw = await owner.sign({ hash: hashMessage({ raw: msg }) });
    const v = parseInt(raw.slice(130, 132), 16) + 4;
    const signature = `${raw.slice(0, 130)}${v.toString(16)}` as Hex;
    return {
      hash,
      signature,
      bookedAt: Date.now(),
      order: { salt: o.salt.toString(), maker, marketId: '1', option: o.option, isBuy: o.isBuy, price: o.price, size: o.size.toString(), expiration: o.expiration.toString(), nonce: '0' },
    };
  }

  function settler(sql: SqlStorage) {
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
      alert: (code) => alerts.push(code),
      report: async (_m, b) => void outcomes.push(b),
    };
    return { s: new Settler(deps), outcomes, alerts };
  }
  const fresh = () => {
    const sql = nodeSql();
    for (const q of SETTLER_SCHEMA) sql.exec(q);
    return sql;
  };

  it('a direct match between two real Safes settles (the real check frame runs only allowlisted code)', async () => {
    const sql = fresh();
    const { s, outcomes, alerts } = settler(sql);
    const sell = await safeOrder('safeMaker1', { isBuy: false, price: 55 });
    const buy = await safeOrder('safeTaker', { isBuy: true, price: 60 });
    const p: WireProposal = { kind: 'direct', marketId: '1', taker: buy, makers: [sell], fills: [sell.order.size], takerFill: sell.order.size };
    expect(await s.submit(p)).toEqual({ accepted: true });
    for (let i = 0; i < 8 && outcomes.length === 0; i++) await s.run();
    expect(alerts).toEqual([]);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].dropped ?? []).toEqual([]);
    expect(outcomes[0].applied).toEqual([{ hash: buy.hash, fill: '20000000' }, { hash: sell.hash, fill: '20000000' }]);
  });
});
