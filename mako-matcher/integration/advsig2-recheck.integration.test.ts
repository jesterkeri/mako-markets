// Adversary pass 2 (advsig2): the order-signer re-check and intake against a REAL node (anvil, Monad mode) with the
// real exchange (2dc34f5) and the real Safe v1.4.1 code. Original header follows.
// The settler's own encode, simulate, estimate, send, receipt and trace code against a REAL node: anvil in Monad
// mode with MakoOutcomeExchangeV1 deployed from the mako-contracts checkout at the recorded commit (USDC is the
// contract's own test token). It covers one settled direct match, one InsufficientCash found in simulation
// (dropped, not counted), and one revert in a SENT transaction whose error is read from debug_traceTransaction.
//
//   pnpm test:integration        (skips, saying why, when anvil or the checkout is missing; CI does not run it)
//
// Every key is derived from a public label and controls nothing.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashTypedData, createPublicClient, createWalletClient, defineChain, encodeFunctionData, http, keccak256, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXCHANGE_ABI, type OrderTuple } from '../src/abi';
import { isValidOrderSignature, rpc } from '../src/chain';
import { intakeOrder, planSignature } from '../src/intake';
import { migrate } from '../src/book';
import { queueSignerAccounts, recheckSigners } from '../src/signers';
import { MULTICALL3 } from '../src/chain';
import vectors from '../data/order-abi.json';
import { SAFE_FACTORY, SAFE_SINGLETON } from '../src/wallets';
import { ORDER_TYPES, orderHash } from '../src/order';
import { findContracts, jsonRpc, skipReason, startAnvil, type Anvil } from './anvil';
import { nodeSql } from './sqlite';

const CHAIN_ID = 10143;
const PKG_ROOT = join(import.meta.dirname, '..');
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

describe.skipIf(reason !== null)('advsig2: intake and the order-signer re-check against a real node', () => {
  let anvil: Anvil;
  let exchange: Hex;
  let usdc: Hex;
  let wallet: (a: ReturnType<typeof key>) => ReturnType<typeof createWalletClient>;
  let pub: ReturnType<typeof createPublicClient>;
  let usdcAbi: unknown[];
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


  const chainOf = () => ({ net: { fetch: ((i: RequestInfo | URL, x?: RequestInit) => fetch(i, x)) as typeof fetch, now: () => Date.now(), deadlineAt: Number.MAX_SAFE_INTEGER }, rpcUrl: anvil.url, exchange, chainId: CHAIN_ID });
  const verify = async () => undefined;
  const cfg = () => ({ exchange, chainId: CHAIN_ID, rpcUrl: anvil.url, cancelSecret: null });

  async function regOrder(safe: string, over: Partial<OrderTuple>): Promise<{ o: OrderTuple; sig: Hex }> {
    const now = Number((await pub.getBlock()).timestamp);
    const maker = V.safes[safe].address.toLowerCase() as Hex;
    const o: OrderTuple = { salt: BigInt(Math.floor(Math.random() * 1e9)), maker, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10n * SHARE, expiration: BigInt(now + 3600), nonce: 0n, ...over };
    const sig = await regKey(safe).signTypedData({ domain: { name: 'Mako Market Exchange', version: '1', chainId: CHAIN_ID, verifyingContract: exchange }, types: ORDER_TYPES, primaryType: 'Order', message: o });
    return { o, sig };
  }
  const body = (o: OrderTuple, sig: Hex) => ({ order: { salt: o.salt.toString(), maker: o.maker, marketId: o.marketId.toString(), option: o.option, isBuy: o.isBuy, price: o.price, size: o.size.toString(), expiration: o.expiration.toString(), nonce: o.nonce.toString() }, signature: sig });
  async function place(sql: SqlStorage, o: OrderTuple, sig: Hex) {
    const alerts: string[] = [];
    const r = await intakeOrder({ sql, cfg: cfg() as never, chain: chainOf(), now: () => Date.now() + 60_000 * 0, alert: (c, d) => void alerts.push(`${c} ${d}`), marketId: 1n, refusedToday: async () => false, verifyChain: verify }, body(o, sig));
    return { r, alerts };
  }
  const book = (sql: SqlStorage) => (sql.exec('SELECT hash FROM orders ORDER BY seq').toArray() as { hash: string }[]).map((x) => x.hash);

  it('Multicall3 (viem\'s published bytecode) is put at its canonical address, as on Monad', async () => {
    // viem publishes Multicall3's runtime bytecode (the canonical deployment's) as a constant; read it from the package
    const src = readFileSync(join(PKG_ROOT, 'node_modules', 'viem', '_esm', 'constants', 'contracts.js'), 'utf8');
    const bytecode = /multicall3Bytecode = '(0x[0-9a-f]+)'/.exec(src)![1];
    const init = '0x608060405234801561001057600080fd5b506115b9806100206000396000f3fe';
    if (!bytecode.startsWith(init)) throw new Error('viem Multicall3 bytecode is not the expected init code');
    await jsonRpc(anvil.url, 'anvil_setCode', [MULTICALL3, `0x${bytecode.slice(init.length)}`]);
    const code = (await jsonRpc(anvil.url, 'eth_getCode', [MULTICALL3, 'latest'])) as string;
    expect(code.length).toBeGreaterThan(10);
  });

  it('intake books a registered-signer order on the real chain, the re-check keeps it, a revoke makes the re-check drop it', async () => {
    await installSafes();
    const sql = nodeSql();
    migrate(sql);
    const a = await regOrder('safeRegRevoked', {});
    const b = await regOrder('safeRegRevoked', { price: 21 });
    const c = await regOrder('safeRegMaker', {});
    for (const x of [a, b, c]) {
      const { r } = await place(sql, x.o, x.sig);
      expect(r.ok, String((r as { code?: string }).code)).toBe(true);
    }
    const alerts: string[] = [];
    queueSignerAccounts(sql, [V.safes.safeRegRevoked.address.toLowerCase() as Hex, V.safes.safeRegMaker.address.toLowerCase() as Hex]);
    await recheckSigners(sql, { ...chainOf(), verify }, (code) => void alerts.push(code), Date.now());
    expect(alerts).toEqual([]);
    expect(book(sql)).toHaveLength(3);
    await safeExec('safeRegRevoked', exchange, exch('setOrderSigner', [ZERO]));
    queueSignerAccounts(sql, [V.safes.safeRegRevoked.address.toLowerCase() as Hex]);
    await recheckSigners(sql, { ...chainOf(), verify }, (code) => void alerts.push(code), Date.now());
    // A failing re-check drops only on its second sighting (adversary on 5bae408): the first look keeps the book.
    expect(book(sql)).toHaveLength(3);
    await recheckSigners(sql, { ...chainOf(), verify }, (code) => void alerts.push(code), Date.now() + 1000);
    expect(alerts).toEqual([]);
    expect(book(sql)).toEqual([orderHash(c.o, { chainId: CHAIN_ID, exchange })]);
  });

  it('an owner swap is judged by the re-check at the latest block (no log needed): the swapped Safe\'s order is dropped', async () => {
    await installSafes();
    const sql = nodeSql();
    migrate(sql);
    const a = await regOrder('safeRegSwapped', {});
    expect((await place(sql, a.o, a.sig)).r).toMatchObject({ ok: true });
    const stranger = privateKeyToAccount(V.keys.safeOwnerStranger.privateKey).address;
    await safeExec('safeRegSwapped', V.safes.safeRegSwapped.address, encodeFunctionData({ abi: SAFE_ABI, functionName: 'swapOwner', args: ['0x0000000000000000000000000000000000000001', regKey('safeRegSwapped').address, stranger] }));
    const alerts: string[] = [];
    queueSignerAccounts(sql, [V.safes.safeRegSwapped.address.toLowerCase() as Hex]);
    await recheckSigners(sql, { ...chainOf(), verify }, (code) => void alerts.push(code), Date.now());
    // A failing re-check drops only on its second sighting (adversary on 5bae408): the first look keeps the book.
    expect(book(sql)).toHaveLength(1);
    await recheckSigners(sql, { ...chainOf(), verify }, (code) => void alerts.push(code), Date.now() + 1000);
    expect(alerts).toEqual([]);
    expect(book(sql)).toEqual([]);
  });
  it('a Safe-form (v + 4) order, and its high-s twin, book on the real chain; a revoke drops the registered order and keeps both', async () => {
    await installSafes();
    const sql = nodeSql();
    migrate(sql);
    const safe = 'safeRegMaker';
    const safeAddr = V.safes[safe].address.toLowerCase() as Hex;
    // put the registration back (an earlier test may have changed it) so the registered order is valid now
    await safeExec(safe, exchange, exch('setOrderSigner', [regKey(safe).address]));
    const plain = await regOrder(safe, { price: 30 });
    const target = await regOrder(safe, { price: 31 });
    const hash = orderHash(target.o, { chainId: CHAIN_ID, exchange });
    const safeMsgHash = hashTypedData({ domain: { chainId: CHAIN_ID, verifyingContract: safeAddr }, types: { SafeMessage: [{ name: 'message', type: 'bytes' }] }, primaryType: 'SafeMessage', message: { message: hash } });
    const eth = await regKey(safe).signMessage({ message: { raw: safeMsgHash } });
    const v = parseInt(eth.slice(130, 132), 16);
    const safeForm = `${eth.slice(0, 130)}${(v + 4).toString(16)}` as Hex;
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const s2 = BigInt(`0x${eth.slice(66, 130)}`);
    const flipped = v === 27 ? 28 : 27;
    const twin = `0x${eth.slice(2, 66)}${(N - s2).toString(16).padStart(64, '0')}${(flipped + 4).toString(16)}` as Hex;
    const results: Record<string, string> = {};
    for (const [name, o, sig] of [['registered', plain.o, plain.sig], ['safeForm', target.o, safeForm]] as const) {
      const r = await place(sql, o, sig);
      results[name] = r.r.ok ? 'booked' : (r.r as { code: string }).code;
    }
    // the twin is a different byte string for the SAME order hash: intake refuses the duplicate hash, so ask the chain and the plan directly
    const chain = chainOf();
    const plan = await planSignature({ chain, verifyChain: verify }, target.o, hash, twin);
    const view = plan.view ? await isValidOrderSignature(chain, target.o, twin) : null;
    results.twin = `${plan.refusal?.code ?? 'plan-ok'}/${view?.kind ?? 'no-view'}`;
    expect(results).toEqual({ registered: 'booked', safeForm: 'booked', twin: 'plan-ok/valid' });
    await safeExec(safe, exchange, exch('setOrderSigner', [ZERO]));
    const alerts: string[] = [];
    queueSignerAccounts(sql, [safeAddr]);
    await recheckSigners(sql, { ...chainOf(), verify }, (code) => void alerts.push(code), Date.now());
    // A failing re-check drops only on its second sighting (adversary on 5bae408): the first look keeps the book.
    expect(book(sql)).toHaveLength(2);
    await recheckSigners(sql, { ...chainOf(), verify }, (code) => void alerts.push(code), Date.now() + 1000);
    expect(alerts).toEqual([]);
    expect(book(sql)).toEqual([hash]);
  });
});
