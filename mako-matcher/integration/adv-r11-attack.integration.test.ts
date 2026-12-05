// Adversary pass against 943ef9d (Codex MATCHER R11 change): real-node probes of the Overfill reconcile and of the
// replacement of a pending call. Same rig as settle.integration.test.ts (anvil in Monad mode, mako-contracts at the
// recorded commit); skips with a reason when they are missing.
//
//   pnpm test:integration
//
// Every key is derived from a public label and controls nothing.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, createWalletClient, defineChain, http, keccak256, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXCHANGE_ABI, type OrderTuple } from '../src/abi';
import { rpc } from '../src/chain';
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
// anvil has no Multicall3 (Monad has, at this address). Runtime code of a 12-line stand-in with the same aggregate3
// ABI, built with forge 1.8.1 from a contract written for this test (aggregate3 only: per-call target.call, result
// array); it is the only thing the settler's chain reads need from Multicall3.
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTICALL3_CODE = '0x60806040526004361061001d575f3560e01c806382ad56cb14610021575b5f5ffd5b61003b600480360381019061003691906102da565b610051565b60405161004891906104a4565b60405180910390f35b60608282905067ffffffffffffffff8111156100705761006f6104c4565b5b6040519080825280602002602001820160405280156100a957816020015b610096610256565b81526020019060019003908161008e5790505b5090505f5f90505b8383905081101561024f575f5f8585848181106100d1576100d06104f1565b5b90506020028101906100e3919061052a565b5f0160208101906100f491906105ab565b73ffffffffffffffffffffffffffffffffffffffff1686868581811061011d5761011c6104f1565b5b905060200281019061012f919061052a565b806040019061013e91906105d6565b60405161014c929190610674565b5f604051808303815f865af19150503d805f8114610185576040519150601f19603f3d011682016040523d82523d5f602084013e61018a565b606091505b50915091508585848181106101a2576101a16104f1565b5b90506020028101906101b4919061052a565b60200160208101906101c691906106b6565b61020b578161020a576040517f08c379a00000000000000000000000000000000000000000000000000000000081526004016102019061073b565b60405180910390fd5b5b6040518060400160405280831515815260200182815250848481518110610235576102346104f1565b5b6020026020010181905250505080806001019150506100b1565b5092915050565b60405180604001604052805f15158152602001606081525090565b5f5ffd5b5f5ffd5b5f5ffd5b5f5ffd5b5f5ffd5b5f5f83601f84011261029a57610299610279565b5b8235905067ffffffffffffffff8111156102b7576102b661027d565b5b6020830191508360208202830111156102d3576102d2610281565b5b9250929050565b5f5f602083850312156102f0576102ef610271565b5b5f83013567ffffffffffffffff81111561030d5761030c610275565b5b61031985828601610285565b92509250509250929050565b5f81519050919050565b5f82825260208201905092915050565b5f819050602082019050919050565b5f8115159050919050565b6103628161034e565b82525050565b5f81519050919050565b5f82825260208201905092915050565b8281835e5f83830152505050565b5f601f19601f8301169050919050565b5f6103aa82610368565b6103b48185610372565b93506103c4818560208601610382565b6103cd81610390565b840191505092915050565b5f604083015f8301516103ed5f860182610359565b506020830151848203602086015261040582826103a0565b9150508091505092915050565b5f61041d83836103d8565b905092915050565b5f602082019050919050565b5f61043b82610325565b610445818561032f565b9350836020820285016104578561033f565b805f5b8581101561049257848403895281516104738582610412565b945061047e83610425565b925060208a0199505060018101905061045a565b50829750879550505050505092915050565b5f6020820190508181035f8301526104bc8184610431565b905092915050565b7f4e487b71000000000000000000000000000000000000000000000000000000005f52604160045260245ffd5b7f4e487b71000000000000000000000000000000000000000000000000000000005f52603260045260245ffd5b5f5ffd5b5f5ffd5b5f5ffd5b5f823560016060038336030381126105455761054461051e565b5b80830191505092915050565b5f73ffffffffffffffffffffffffffffffffffffffff82169050919050565b5f61057a82610551565b9050919050565b61058a81610570565b8114610594575f5ffd5b50565b5f813590506105a581610581565b92915050565b5f602082840312156105c0576105bf610271565b5b5f6105cd84828501610597565b91505092915050565b5f5f833560016020038436030381126105f2576105f161051e565b5b80840192508235915067ffffffffffffffff82111561061457610613610522565b5b6020830192506001820236038313156106305761062f610526565b5b509250929050565b5f81905092915050565b828183375f83830152505050565b5f61065b8385610638565b9350610668838584610642565b82840190509392505050565b5f610680828486610650565b91508190509392505050565b6106958161034e565b811461069f575f5ffd5b50565b5f813590506106b08161068c565b92915050565b5f602082840312156106cb576106ca610271565b5b5f6106d8848285016106a2565b91505092915050565b5f82825260208201905092915050565b7f6661696c000000000000000000000000000000000000000000000000000000005f82015250565b5f6107256004836106e1565b9150610730826106f1565b602082019050919050565b5f6020820190508181035f83015261075281610719565b905091905056fea2646970667358221220f76b8dbbf14913a54290c24f02a6547f1981b07007296c6b19b54506a823830264736f6c634300081e0033';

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
    await jsonRpc(anvil.url, 'anvil_setCode', [MULTICALL3, MULTICALL3_CODE]);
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


  it('Overfill on a real node: the book is behind, the chain shows the fill, the order is reconciled not dropped', async () => {
    const maker = await order(MAKER, { isBuy: false, price: 55, size: 40n * SHARE });
    const t1 = await order(TAKER, { isBuy: true, price: 60, size: 20n * SHARE });
    const a = settler(fresh());
    await a.s.submit({ kind: 'direct', marketId: '1', taker: t1, makers: [maker], fills: ['20000000'], takerFill: '20000000' });
    for (let i = 0; i < 6 && a.outcomes.length === 0; i++) await a.s.run();
    expect(a.outcomes[0]?.applied).toBeDefined();
    // the settler lost its storage: a fresh one is asked to settle 40 shares against the order's 20 left
    const t2 = await order(TAKER, { isBuy: true, price: 60, size: 40n * SHARE });
    const sqlB = fresh();
    const b = settler(sqlB);
    // A simulated Overfill stands on its second sighting (fix on 943ef9d): the first proposal goes back unchanged.
    const over = { kind: 'direct' as const, marketId: '1', taker: t2, makers: [maker], fills: ['40000000'], takerFill: '40000000' };
    await b.s.submit(over);
    for (let i = 0; i < 6 && b.outcomes.length === 0; i++) await b.s.run();
    expect(b.outcomes).toHaveLength(1);
    expect(b.outcomes[0].dropped ?? []).toEqual([]);
    expect(b.outcomes[0].reconcile, 'nothing on the first sighting').toBeUndefined();
    await b.s.submit(over);
    for (let i = 0; i < 6 && b.outcomes.length === 1; i++) await b.s.run();
    expect(b.outcomes).toHaveLength(2);
    expect(b.outcomes[1].dropped ?? []).toEqual([]);
    expect(b.outcomes[1].reconcile).toEqual([{ hash: maker.hash, filled: '20000000' }]);
  });

  // The node holds the replacement and no longer shows the original by hash (anvil: replaced in its pool). Returns what
  // the settler sent and alerted over three more ticks inside STRAND_WAIT_MS.
  async function ticksAfterReplacement() {
    const sql = fresh();
    let shift = 0;
    const { s, outcomes, alerts } = settler(sql, undefined, () => Date.now() + shift);
    const sell = await order(MAKER, { isBuy: false, price: 55 });
    const buy = await order(TAKER, { isBuy: true, price: 60 });
    await jsonRpc(anvil.url, 'evm_setAutomine', [false]);
    try {
      await s.submit(direct(buy, sell));
      for (let i = 0; i < 4 && q(sql, "SELECT hash FROM send_log WHERE status = 'sent'").length === 0; i++) await s.run();
      shift = 3_600_000; // both orders have expired by the settler's clock
      methods.length = 0;
      await s.run();
      expect(alerts).toContain('rebroadcast_replaced');
      expect(methods.filter((m) => m === 'eth_sendRawTransaction'), 'the replacement went out once').toHaveLength(1);
      const alertsBefore = alerts.length;
      methods.length = 0;
      for (let i = 0; i < 3; i++) await s.run();
      expect(outcomes).toHaveLength(0);
      return { sent: methods.filter((m) => m === 'eth_sendRawTransaction').length, newAlerts: alerts.slice(alertsBefore) };
    } finally {
      await jsonRpc(anvil.url, 'evm_setAutomine', [true]);
      await jsonRpc(anvil.url, 'evm_mine', []);
    }
  }

  it('README settlement section: a replacement is broadcast at most once per STRAND_WAIT_MS, not once per tick', async () => {
    const r = await ticksAfterReplacement();
    expect(r.sent, 'broadcasts in the three ticks after the replacement was taken').toBe(0);
  });

  it('a node that already holds the replacement ("transaction already imported") raises no broadcast_unconfirmed alert', async () => {
    const r = await ticksAfterReplacement();
    expect(r.newAlerts).not.toContain('broadcast_unconfirmed');
  });
});
