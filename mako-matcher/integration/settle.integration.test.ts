// The settler's own encode, simulate, estimate, send, receipt and trace code against a REAL node: anvil in Monad
// mode with MakoOutcomeExchangeV1 deployed from the mako-contracts checkout at the recorded commit (USDC is the
// contract's own test token). It covers one settled direct match, one InsufficientCash found in simulation
// (dropped, not counted), one revert in a SENT transaction whose error is read from debug_traceTransaction, and a
// pending call past its orders' expiry replaced at a fee the node accepts (Codex MATCHER R11 F1).
//
//   pnpm test:integration        (skips, saying why, when anvil or the checkout is missing; CI does not run it)
//
// Every key is derived from a public label and controls nothing.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, http, keccak256, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXCHANGE_ABI, type OrderTuple } from '../src/abi';
import { isValidOrderSignature, rpc } from '../src/chain';
import { planSignature } from '../src/intake';
import vectors from '../data/order-abi.json';
import { SAFE_FACTORY, SAFE_SINGLETON } from '../src/wallets';
import type { Rec, WireProposal } from '../src/encode';
import { ORDER_TYPES, orderHash } from '../src/order';
import type { Outcome } from '../src/outcome';
import { Settler, SETTLER_SCHEMA, type SettleDeps } from '../src/settle';
import { findContracts, jsonRpc, skipReason, startAnvil, type Anvil } from './anvil';
import { nodeSql } from './sqlite';

const CHAIN_ID = 10143;
const reason = skipReason();
if (reason) console.warn(`integration test SKIPPED: ${reason}`);

const key = (label: string) => privateKeyToAccount(keccak256(new TextEncoder().encode(`mako-matcher integration key: ${label} (public label, controls nothing)`) as unknown as Hex));
const ADMIN = key('admin');
const OPERATOR = key('operator');
const MAKER = key('maker');
const TAKER = key('taker');
const BROKE = key('broke');
const TAKER2 = key('taker two');
const TREASURY = key('treasury');
const FUNDER: Hex = '0xf00d000000000000000000000000000000000001';
const SHARE = 1_000_000n;

describe.skipIf(reason !== null)('the settler against a real node (anvil, Monad mode)', () => {
  let anvil: Anvil;
  let exchange: Hex;
  let usdc: Hex;
  let wallet: (a: ReturnType<typeof key>) => ReturnType<typeof createWalletClient>;
  let pub: ReturnType<typeof createPublicClient>;
  let usdcAbi: unknown[];
  const methods: string[] = [];

  const art = (rel: string) => JSON.parse(readFileSync(join(findContracts()!, 'out', rel), 'utf8')) as { abi: unknown[]; bytecode: { object: Hex } };

  beforeAll(async () => {
    anvil = await startAnvil(CHAIN_ID);
    const chain = defineChain({ id: CHAIN_ID, name: 'anvil-monad', nativeCurrency: { name: 'MON', symbol: 'MON', decimals: 18 }, rpcUrls: { default: { http: [anvil.url] } } });
    pub = createPublicClient({ chain, transport: http(anvil.url) });
    wallet = (a) => createWalletClient({ account: a, chain, transport: http(anvil.url) });
    for (const a of [ADMIN, OPERATOR, MAKER, TAKER, BROKE, TAKER2, TREASURY]) await jsonRpc(anvil.url, 'anvil_setBalance', [a.address, `0x${(10n ** 22n).toString(16)}`]);
    const mock = art('TokenMocks.sol/MockUSDC.json');
    usdcAbi = mock.abi;
    const ex = art('MakoOutcomeExchangeV1.sol/MakoOutcomeExchangeV1.json');
    const send = async (hash: Hex) => {
      const r = await pub.waitForTransactionReceipt({ hash });
      if (r.status !== 'success') throw new Error('setup transaction reverted');
      return r;
    };
    usdc = (await send(await wallet(ADMIN).deployContract({ abi: mock.abi as never, bytecode: mock.bytecode.object, args: [] } as never))).contractAddress!;
    exchange = (await send(await wallet(ADMIN).deployContract({ abi: ex.abi as never, bytecode: ex.bytecode.object, args: [usdc, TREASURY.address] } as never))).contractAddress!;
    const w = (a: ReturnType<typeof key>) => wallet(a);
    const call = async (a: ReturnType<typeof key>, address: Hex, abi: unknown[], functionName: string, args: unknown[]) => send(await w(a).writeContract({ address, abi, functionName, args } as never));
    const now = Number((await pub.getBlock()).timestamp);
    await call(ADMIN, exchange, EXCHANGE_ABI as never, 'setOperator', [OPERATOR.address, true]);
    await call(ADMIN, exchange, EXCHANGE_ABI as never, 'createMarket', [3, 0, BigInt(now + 86_400), BigInt(now + 172_800), 10n ** 12n, `0x${'00'.repeat(32)}`]);
    for (const [who, amount] of [[MAKER, 1000n * SHARE], [TAKER, 1000n * SHARE], [TAKER2, 100n * SHARE]] as const) {
      await call(who, usdc, usdcAbi, 'mint', [who.address, amount]);
      await call(who, usdc, usdcAbi, 'approve', [exchange, amount]);
      await call(who, exchange, EXCHANGE_ABI as never, 'deposit', [amount]);
    }
    await call(MAKER, exchange, EXCHANGE_ABI as never, 'mintSets', [1n, 100n * SHARE]);
    // the funder: a contract whose cap() returns 10^18 wei (PUSH32 cap, MSTORE, RETURN)
    await jsonRpc(anvil.url, 'anvil_setCode', [FUNDER, `0x7f${(10n ** 18n).toString(16).padStart(64, '0')}60005260206000f3`]);
  });

  afterAll(() => anvil?.stop());

  async function order(who: ReturnType<typeof key>, over: Partial<OrderTuple>): Promise<Rec> {
    const now = Number((await pub.getBlock()).timestamp);
    const o: OrderTuple = { salt: BigInt(Math.floor(Math.random() * 1e9)), maker: who.address.toLowerCase() as Hex, marketId: 1n, option: 0, isBuy: true, price: 60, size: 20n * SHARE, expiration: BigInt(now + 3600), nonce: 0n, ...over };
    const signature = await who.signTypedData({ domain: { name: 'Mako Market Exchange', version: '1', chainId: CHAIN_ID, verifyingContract: exchange }, types: ORDER_TYPES, primaryType: 'Order', message: o });
    return {
      hash: orderHash(o, { chainId: CHAIN_ID, exchange }),
      signature,
      bookedAt: Date.now(),
      order: { salt: o.salt.toString(), maker: o.maker, marketId: '1', option: o.option, isBuy: o.isBuy, price: o.price, size: o.size.toString(), expiration: o.expiration.toString(), nonce: '0' },
    };
  }
  const direct = (taker: Rec, maker: Rec): WireProposal => ({ kind: 'direct', marketId: '1', taker, makers: [maker], fills: [maker.order.size], takerFill: maker.order.size });

  function settler(sql: SqlStorage, beforeBroadcast?: () => Promise<void>, now: () => number = () => Date.now()) {
    const outcomes: Outcome[] = [];
    const alerts: string[] = [];
    const chain = {
      net: { fetch: ((i: RequestInfo | URL, x?: RequestInit) => {
        const b = x?.body ? (JSON.parse(String(x.body)) as { method: string }) : null;
        if (b) methods.push(b.method);
        return fetch(i, x);
      }) as typeof fetch, now: () => Date.now(), deadlineAt: Number.MAX_SAFE_INTEGER },
      rpcUrl: anvil.url,
      exchange,
      chainId: CHAIN_ID,
    };
    const deps: SettleDeps = {
      sql,
      chain,
      verifyChain: async () => undefined,
      now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      sender: OPERATOR.address.toLowerCase() as Hex,
      signRaw: (tx) => OPERATOR.signTransaction({ type: 'eip1559', value: 0n, ...tx }),
      async broadcast(raw) {
        if (beforeBroadcast) await beforeBroadcast();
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
  const q = (sql: SqlStorage, s: string, ...a: unknown[]) => sql.exec(s, ...a).toArray() as Record<string, unknown>[];
  const position = async (who: ReturnType<typeof key>, option = 0) => (await pub.readContract({ address: exchange, abi: EXCHANGE_ABI as never, functionName: 'positionOf', args: [1n, option, who.address] } as never)) as bigint;

  it('settles one direct match: encoded from records, simulated, estimated, sent, receipted', async () => {
    const sql = fresh();
    const { s, outcomes } = settler(sql);
    const sell = await order(MAKER, { isBuy: false, price: 55 });
    const buy = await order(TAKER, { isBuy: true, price: 60 });
    const before = await position(TAKER);
    expect(await s.submit(direct(buy, sell))).toEqual({ accepted: true });
    for (let i = 0; i < 6 && outcomes.length === 0; i++) await s.run();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].applied).toEqual([{ hash: buy.hash, fill: '20000000' }, { hash: sell.hash, fill: '20000000' }]);
    expect(await position(TAKER)).toBe(before + 20n * SHARE);
    const log = q(sql, 'SELECT status, charge, reserved, gas_limit FROM send_log');
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe('settled');
    expect(BigInt(log[0].charge as string)).toBeGreaterThan(0n);
    expect(BigInt(log[0].charge as string)).toBeLessThanOrEqual(BigInt(log[0].reserved as string));
    expect(q(sql, 'SELECT sends FROM counters')).toEqual([{ sends: 1 }]);
  });

  it('an InsufficientCash found in the simulation drops the order, counts nothing, and sends nothing', async () => {
    const sql = fresh();
    const { s, outcomes } = settler(sql);
    const sell = await order(MAKER, { isBuy: false, price: 55 });
    const broke = await order(BROKE, { isBuy: true, price: 60 }); // BROKE has no cash in the exchange
    const nonceBefore = await pub.getTransactionCount({ address: OPERATOR.address });
    // a simulated party drop stands only on its second sighting (R44): the first look drops nothing and sends nothing
    await s.submit(direct(broke, sell));
    for (let i = 0; i < 4 && outcomes.length === 0; i++) await s.run();
    expect(outcomes[0]?.dropped ?? [], 'nothing is dropped on the first sighting').toEqual([]);
    await s.submit(direct(broke, sell));
    for (let i = 0; i < 4 && outcomes.length === 1; i++) await s.run();
    expect(outcomes[1].dropped).toEqual([{ hash: broke.hash, reason: 'insufficient_cash' }]);
    expect(outcomes[1].applied).toBeUndefined();
    expect(q(sql, 'SELECT COUNT(*) AS n FROM failures')).toEqual([{ n: 0 }]);
    expect(q(sql, 'SELECT COUNT(*) AS n FROM send_log')).toEqual([{ n: 0 }]);
    expect(await pub.getTransactionCount({ address: OPERATOR.address })).toBe(nonceBefore);
  });

  it('a revert in a SENT transaction is read from debug_traceTransaction, dropped and counted once', async () => {
    const sql = fresh();
    const sell = await order(MAKER, { isBuy: false, price: 55 });
    const buy = await order(TAKER2, { isBuy: true, price: 60 }); // TAKER2 has exactly 100 shares of cash
    // between the simulation and the inclusion TAKER2 withdraws its cash: the sent call reverts InsufficientCash
    const { s, outcomes } = settler(sql, async () => {
      const h = await wallet(TAKER2).writeContract({ address: exchange, abi: EXCHANGE_ABI as never, functionName: 'withdraw', args: [100n * SHARE] } as never);
      await pub.waitForTransactionReceipt({ hash: h });
    });
    methods.length = 0;
    await s.submit(direct(buy, sell));
    for (let i = 0; i < 8 && outcomes.length === 0; i++) await s.run();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].dropped).toEqual([{ hash: buy.hash, reason: 'insufficient_cash' }]);
    expect(q(sql, 'SELECT status FROM send_log')).toEqual([{ status: 'reverted' }]);
    expect(q(sql, 'SELECT n FROM failures')).toEqual([{ n: 1 }]);
    // the error came from the mined transaction's trace, and no eth_call was made after the send
    const afterSend = methods.slice(methods.indexOf('eth_sendRawTransaction') + 1);
    expect(afterSend).toContain('debug_traceTransaction');
    expect(afterSend).not.toContain('eth_call');
    expect(afterSend).not.toContain('debug_traceCall');
  });

  // ---- the registered order signer (plan 4.5) against the real exchange (2dc34f5) and the real Safe v1.4.1 code ----
  // The Safe singleton, factory and Safe4337Module code of the shared vectors are put at their real addresses, the
  // vectors' own Safes (same initializers, so same addresses) are created by the real factory, and every registration,
  // revocation and owner swap is the Safe's own execTransaction sent by its owner, as in mako-contracts' Vectors.t.sol.
  const V = vectors as unknown as {
    keys: Record<string, { privateKey: Hex; address: Hex }>;
    safes: Record<string, { address: Hex; ownerAddress: Hex; initializer: Hex; saltNonce: string; owner: string }>;
  };
  const SAFE_ABI = parseAbi([
    'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)',
    'function swapOwner(address prevOwner, address oldOwner, address newOwner)',
    'function isOwner(address owner) view returns (bool)',
  ]);
  const FACTORY_ABI = parseAbi(['function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address)']);
  const ZERO: Hex = `0x${'00'.repeat(20)}`;
  const regKey = (name: string) => privateKeyToAccount(V.keys[V.safes[name].owner].privateKey);
  let safesReady: Promise<void> | null = null;

  const safeExec = async (safe: string, to: Hex, data: Hex) => {
    const owner = regKey(safe);
    const sig = `0x${owner.address.slice(2).toLowerCase().padStart(64, '0')}${'00'.repeat(32)}01` as Hex;
    const h = await wallet(owner).writeContract({ address: V.safes[safe].address, abi: SAFE_ABI, functionName: 'execTransaction', args: [to, 0n, data, 0, 0n, 0n, 0n, ZERO, ZERO, sig] } as never);
    const r = await pub.waitForTransactionReceipt({ hash: h });
    if (r.status !== 'success') throw new Error(`the Safe's own transaction reverted (${safe})`);
  };
  const exch = (functionName: string, args: unknown[]) => encodeFunctionData({ abi: EXCHANGE_ABI as never, functionName, args } as never);

  function installSafes(): Promise<void> {
    safesReady ??= (async () => {
      const dir = findContracts()!;
      const hexFile = (f: string) => `0x${readFileSync(join(dir, 'test/vectors/safe-v1.4.1', f), 'utf8').trim().replace(/^0x/, '')}`;
      for (const [at, f] of [[SAFE_SINGLETON, 'Safe.hex'], [SAFE_FACTORY, 'SafeProxyFactory.hex'], ['0x75cf11467937ce3F2f357CE24ffc3DBF8fD5c226', 'Safe4337Module.hex']] as const) {
        if (!existsSync(join(dir, 'test/vectors/safe-v1.4.1', f))) throw new Error(`${f} is missing from the checkout`);
        await jsonRpc(anvil.url, 'anvil_setCode', [at, hexFile(f)]);
      }
      const mock = art('TokenMocks.sol/MockUSDC.json');
      for (const name of ['safeRegTaker', 'safeRegMaker', 'safeRegRevoked', 'safeRegSwapped']) {
        const owner = regKey(name);
        await jsonRpc(anvil.url, 'anvil_setBalance', [owner.address, `0x${(10n ** 22n).toString(16)}`]);
        const h = await wallet(owner).writeContract({ address: SAFE_FACTORY, abi: FACTORY_ABI, functionName: 'createProxyWithNonce', args: [SAFE_SINGLETON, V.safes[name].initializer, BigInt(V.safes[name].saltNonce)] } as never);
        await pub.waitForTransactionReceipt({ hash: h });
        const code = await pub.getCode({ address: V.safes[name].address });
        if (!code || code === '0x') throw new Error(`the real factory did not create ${name} at the vector's address`);
        const ownerOk = (await pub.readContract({ address: V.safes[name].address, abi: SAFE_ABI, functionName: 'isOwner', args: [owner.address] } as never)) as boolean;
        if (!ownerOk) throw new Error(`${name} does not list its owner`);
        await safeExec(name, exchange, exch('setOrderSigner', [owner.address]));
        // cash for a buy, and shares for a sell, in the exchange under the Safe's own account
        const send = async (hash: Hex) => pub.waitForTransactionReceipt({ hash });
        await send(await wallet(ADMIN).writeContract({ address: usdc, abi: usdcAbi, functionName: 'mint', args: [V.safes[name].address, 1000n * SHARE] } as never));
        await safeExec(name, usdc, encodeFunctionData({ abi: usdcAbi as never, functionName: 'approve', args: [exchange, 1000n * SHARE] } as never));
        await safeExec(name, exchange, exch('deposit', [1000n * SHARE]));
        await safeExec(name, exchange, exch('mintSets', [1n, 100n * SHARE]));
      }
    })();
    return safesReady;
  }

  /// An order whose maker is a vector Safe and which the Safe's owner key signed over the order hash itself (the registered form).
  async function regOrder(safe: string, over: Partial<OrderTuple>): Promise<Rec> {
    const now = Number((await pub.getBlock()).timestamp);
    const maker = V.safes[safe].address.toLowerCase() as Hex;
    const o: OrderTuple = { salt: BigInt(Math.floor(Math.random() * 1e9)), maker, marketId: 1n, option: 0, isBuy: true, price: 60, size: 20n * SHARE, expiration: BigInt(now + 3600), nonce: 0n, ...over };
    const signature = await regKey(safe).signTypedData({ domain: { name: 'Mako Market Exchange', version: '1', chainId: CHAIN_ID, verifyingContract: exchange }, types: ORDER_TYPES, primaryType: 'Order', message: o });
    return {
      hash: orderHash(o, { chainId: CHAIN_ID, exchange }),
      signature,
      bookedAt: Date.now(),
      order: { salt: o.salt.toString(), maker, marketId: '1', option: o.option, isBuy: o.isBuy, price: o.price, size: o.size.toString(), expiration: o.expiration.toString(), nonce: '0' },
    };
  }
  const tupleOf = (r: Rec): OrderTuple => ({ salt: BigInt(r.order.salt), maker: r.order.maker, marketId: BigInt(r.order.marketId), option: r.order.option, isBuy: r.order.isBuy, price: r.order.price, size: BigInt(r.order.size), expiration: BigInt(r.order.expiration), nonce: BigInt(r.order.nonce) });

  it('a registered-signer match between two real Safes settles: the settler finds each isOwner check frame in the real trace', async () => {
    await installSafes();
    const sql = fresh();
    const { s, outcomes, alerts } = settler(sql);
    const sell = await regOrder('safeRegMaker', { isBuy: false, price: 55 });
    const buy = await regOrder('safeRegTaker', { isBuy: true, price: 60 });
    const posOf = async (safe: string) => (await pub.readContract({ address: exchange, abi: EXCHANGE_ABI as never, functionName: 'positionOf', args: [1n, 0, V.safes[safe].address] } as never)) as bigint;
    const before = await posOf('safeRegTaker');
    expect(await s.submit(direct(buy, sell))).toEqual({ accepted: true });
    for (let i = 0; i < 6 && outcomes.length === 0; i++) await s.run();
    expect(alerts).not.toContain('check_frame_missing');
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].dropped ?? []).toEqual([]);
    expect(outcomes[0].applied).toEqual([{ hash: buy.hash, fill: '20000000' }, { hash: sell.hash, fill: '20000000' }]);
    expect(await posOf('safeRegTaker')).toBe(before + 20n * SHARE);
    expect(q(sql, 'SELECT n FROM failures')).toEqual([]);
  });

  describe('the exchange\'s own check, which intake and the tick call, on the real chain', () => {
    const view = async (r: Rec, signature = r.signature) => {
      const chain = { net: { fetch: ((i: RequestInfo | URL, x?: RequestInit) => fetch(i, x)) as typeof fetch, now: () => Date.now(), deadlineAt: Number.MAX_SAFE_INTEGER }, rpcUrl: anvil.url, exchange, chainId: CHAIN_ID };
      const plan = await planSignature({ chain, verifyChain: async () => undefined }, tupleOf(r), r.hash, signature);
      const v = plan.view ? await isValidOrderSignature(chain, tupleOf(r), signature) : null;
      return { plan, v };
    };

    it('T2b: a registered owner key passes intake\'s plan and the exchange\'s check', async () => {
      await installSafes();
      const r = await regOrder('safeRegMaker', { isBuy: false });
      const { plan, v } = await view(r);
      expect(plan).toMatchObject({ refusal: null, view: true, registered: true });
      expect(v).toEqual({ kind: 'valid' });
    });

    it('regRevoked: after the Safe calls setOrderSigner(0) the same signature is refused', async () => {
      await installSafes();
      const r = await regOrder('safeRegRevoked', { isBuy: false });
      expect((await view(r)).v).toEqual({ kind: 'valid' });
      await safeExec('safeRegRevoked', exchange, exch('setOrderSigner', [ZERO]));
      expect((await view(r)).v).toEqual({ kind: 'invalid' });
    });

    it('regSwapped: the old key stays registered but stops being an owner after swapOwner: refused', async () => {
      await installSafes();
      const r = await regOrder('safeRegSwapped', { isBuy: false });
      expect((await view(r)).v).toEqual({ kind: 'valid' });
      const stranger = privateKeyToAccount(V.keys.safeOwnerStranger.privateKey).address;
      await safeExec('safeRegSwapped', V.safes.safeRegSwapped.address, encodeFunctionData({ abi: SAFE_ABI, functionName: 'swapOwner', args: ['0x0000000000000000000000000000000000000001', regKey('safeRegSwapped').address, stranger] }));
      expect((await view(r)).v).toEqual({ kind: 'invalid' });
    });

    it('a high-s twin of a registered signature: intake refuses it locally, and the real contract refuses it too', async () => {
      await installSafes();
      const r = await regOrder('safeRegMaker', { isBuy: false });
      const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
      const s2 = BigInt(`0x${r.signature.slice(66, 130)}`);
      const v2 = parseInt(r.signature.slice(130, 132), 16);
      const twin = `0x${r.signature.slice(2, 66)}${(N - s2).toString(16).padStart(64, '0')}${v2 === 27 ? '1c' : '1b'}` as Hex;
      const chain = { net: { fetch: ((i: RequestInfo | URL, x?: RequestInit) => fetch(i, x)) as typeof fetch, now: () => Date.now(), deadlineAt: Number.MAX_SAFE_INTEGER }, rpcUrl: anvil.url, exchange, chainId: CHAIN_ID };
      expect((await view(r, twin)).plan.refusal).toMatchObject({ code: 'unsupported_wallet' });
      expect(await isValidOrderSignature(chain, tupleOf(r), twin)).toEqual({ kind: 'invalid' });
    });
  });

  it('a pending call past its orders\' expiry is replaced at a fee the node accepts, and its orders go back (Codex R11 F1)', async () => {
    const sql = fresh();
    let shift = 0;
    const { s, outcomes, alerts } = settler(sql, undefined, () => Date.now() + shift);
    const sell = await order(MAKER, { isBuy: false, price: 55 });
    const buy = await order(TAKER, { isBuy: true, price: 60 });
    const before = await position(TAKER);
    // The node keeps the call pending: no block is mined until the test mines one.
    await jsonRpc(anvil.url, 'evm_setAutomine', [false]);
    try {
      await s.submit(direct(buy, sell));
      for (let i = 0; i < 4 && q(sql, "SELECT hash FROM send_log WHERE status = 'sent'").length === 0; i++) await s.run();
      const sent = q(sql, "SELECT hash FROM send_log WHERE status = 'sent'")[0]?.hash as Hex;
      expect(sent, 'the call was sent').toBeDefined();
      expect((await pub.getTransaction({ hash: sent })).blockNumber, 'the node holds it, pending').toBeNull();
      shift = 3_600_000; // the settler's clock passes both orders' expiry (block time + 3600 s)
      await s.run();
      expect(alerts).toContain('rebroadcast_replaced');
      expect(alerts, 'the node refused the replacement').not.toContain('broadcast_unconfirmed');
      const rep = q(sql, "SELECT hash FROM send_log WHERE status = 'replacement'")[0]?.hash as Hex;
      expect(rep, 'the replacement was logged').toBeDefined();
      await jsonRpc(anvil.url, 'evm_mine', []);
      expect((await pub.getTransactionReceipt({ hash: rep })).status, 'the replacement took the nonce').toBe('success');
      await expect(pub.getTransactionReceipt({ hash: sent }), 'the original never mined').rejects.toThrow();
      for (let i = 0; i < 8 && outcomes.length === 0; i++) {
        shift += 130_000; // past STRAND_WAIT_MS between looks
        await s.run();
      }
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0].applied, 'nothing settled').toBeUndefined();
      expect(await position(TAKER)).toBe(before);
    } finally {
      await jsonRpc(anvil.url, 'evm_setAutomine', [true]);
    }
  });
});
