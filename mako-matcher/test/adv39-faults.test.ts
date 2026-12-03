// Adversary R39: the real market object and the real settler on one fake chain with faults injected at random: the
// report to the market is lost before or after it was applied, the broadcast answer is lost, a sent call stays pending
// for a while, the node is down for some reads, orders are cancelled on chain. When everything has quiesced, the
// market's book must agree with the chain (filled per order), and nothing the chain shows filled or cancelled may
// still be booked.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { keccak256, toBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import type { OrderTuple } from '../src/abi';
import { migrate } from '../src/book';
import { decodeMatch } from '../src/encode';
import type { Env } from '../src/env';
import { handleAlarm, handleRequest, type MarketDeps } from '../src/market';
import { DOMAIN_NAME, DOMAIN_VERSION, ORDER_TYPES, orderHash } from '../src/order';
import { Settler, SETTLER_SCHEMA } from '../src/settle';
import { heldHashes, isRefused, refusalsSince } from '../src/settler';
import { CHAIN_ID, EXCHANGE, makeFetch } from './fake';
import { rig, SettleWorld } from './settle-world';
import { body } from './vectors';

const SH = 1_000_000n;
const WALLETS = Array.from({ length: 5 }, (_, i) => privateKeyToAccount(keccak256(toBytes(`mako-matcher adv39 wallet ${i} (public label, controls nothing)`))));

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function run(seed: number, steps: number): Promise<string[]> {
  const mid = String(9000 + seed);
  const stub = env.MARKET.get(env.MARKET.idFromName(mid));
  const violations: string[] = [];
  await runInDurableObject(stub, async (_i, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    for (const t of ['orders', 'meta', 'alerts', 'refused_drops', 'order_fills', 'cancelled_orders', 'outcomes_seen']) sql.exec(`DROP TABLE IF EXISTS ${t}`);
    migrate(sql);
    for (const t of ['refused_accounts', 'pending', 'in_flight', 'send_log', 'counters', 'failures', 'outbox']) sql.exec(`DROP TABLE IF EXISTS ${t}`);
    for (const s of SETTLER_SCHEMA) sql.exec(s);

    const sw = new SettleWorld();
    sw.markets.set(mid, { nOptions: 3, status: 1, tradingClose: 4_000_000_000n, positionCap: 10n ** 12n, feeRate: 0n });
    for (const a of WALLETS) {
      sw.setCash(a.address, 10n ** 15n);
      for (let o = 0; o < 3; o++) sw.setPosition(BigInt(mid), o, a.address, 10n ** 12n);
    }
    const r = rig(sw);
    r.over.K = 1_000_000n;
    const R = rng(seed);
    const nowS = () => BigInt(Math.floor(sw.nowMs / 1000));
    const v = (msg: string) => violations.push(`seed ${seed}: ${msg}`);
    let faults = true;
    const placed = new Map<Hex, OrderTuple>();

    // a sent call is mined at once, or stays pending until a later step
    const pendingMined: Hex[] = [];
    const mine = (s: { hash: Hex; input: Hex }) => {
      const d = decodeMatch(s.input)!;
      const parties = [d.taker, ...d.makers];
      const fills = [d.takerFill, ...d.fills];
      parties.forEach((o, i) => {
        const h = orderHash(o, { chainId: CHAIN_ID, exchange: EXCHANGE });
        const prev = sw.orders.get(h) ?? { filled: 0n, cancelled: false };
        sw.orders.set(h, { filled: prev.filled + fills[i], cancelled: prev.cancelled });
      });
    };
    sw.onSend = (s) => {
      const d = decodeMatch(s.input)!;
      // the contract's own refusals that matter here: overfill, cancelled, expired
      const parties = [d.taker, ...d.makers];
      const fills = [d.takerFill, ...d.fills];
      for (let i = 0; i < parties.length; i++) {
        const o = parties[i];
        const h = orderHash(o, { chainId: CHAIN_ID, exchange: EXCHANGE });
        const st = sw.orders.get(h) ?? { filled: 0n, cancelled: false };
        if (st.cancelled) return { revert: { name: 'OrderCancelled', args: [h] } };
        if (st.filled + fills[i] > o.size) return { revert: { name: 'Overfill', args: [h] } };
        if (o.expiration < nowS()) return { revert: { name: 'Expired', args: [h] } };
      }
      if (faults && R() < 0.25) {
        pendingMined.push(s.hash);
        return { pending: true, rejectSend: R() < 0.5 };
      }
      mine(s);
      return { status: 1, rejectSend: faults && R() < 0.2 };
    };
    // a node that is down for some reads
    const flaky = ['eth_getTransactionReceipt', 'debug_traceCall', 'eth_estimateGas', 'eth_getTransactionByHash', 'eth_getTransactionCount'];
    const reshuffle = () => {
      sw.failMethod = {};
      if (faults) for (const m of flaky) if (R() < 0.15) sw.failMethod[m] = 'down';
    };
    sw.sim = (d) => {
      if (!d) return {};
      const parties = [d.taker, ...d.makers];
      const fills = [d.takerFill, ...d.fills];
      for (let i = 0; i < parties.length; i++) {
        const o = parties[i];
        const h = orderHash(o, { chainId: CHAIN_ID, exchange: EXCHANGE });
        const st = sw.orders.get(h) ?? { filled: 0n, cancelled: false };
        if (st.cancelled) return { revert: { name: 'OrderCancelled', args: [h] } };
        if (st.filled + fills[i] > o.size) return { revert: { name: 'Overfill', args: [h] } };
      }
      return {};
    };

    const mdeps: MarketDeps = {
      fetch: makeFetch(sw),
      now: () => sw.nowMs,
      log: () => undefined,
      refusedToday: async (m) => isRefused(sql, m, sw.nowMs),
      refusalsSince: async (since) => refusalsSince(sql, since, sw.nowMs).map((x) => ({ maker: x.maker as Hex, day: x.day })),
      held: async () => new Set(heldHashes(sql)),
      async settle(b) {
        if (faults && R() < 0.1) throw new Error('hand-off answer lost'); // the settler may have taken it: it did not here
        const res = await settler.submit(b);
        if (faults && res.accepted && R() < 0.1) throw new Error('hand-off answer lost after acceptance');
        return { accepted: res.accepted, reason: res.reason };
      },
    };
    r.over.report = async (m, b) => {
      const lose = faults ? R() : 1;
      if (lose < 0.15) throw new Error('report lost before delivery');
      const res = await handleRequest(state, env as unknown as Env, new Request('https://market/outcome', { method: 'POST', headers: { 'x-market-id': m }, body: JSON.stringify(b) }), mdeps);
      if (!res.ok) throw new Error('market refused the outcome');
      if (lose < 0.3) throw new Error('report applied, answer lost');
    };
    const settler: Settler = r.settler(sql);
    const call = async (method: string, path: string, b?: unknown) =>
      handleRequest(state, env as unknown as Env, new Request(`https://market${path}`, { method, headers: { 'x-market-id': mid }, body: b === undefined ? undefined : JSON.stringify(b) }), mdeps);
    const tickMarket = async () => {
      await state.storage.deleteAlarm();
      await handleAlarm(state, env as unknown as Env, mdeps);
    };
    const minePending = () => {
      for (const h of [...pendingMined]) {
        if (!faults || R() < 0.5) {
          const s = sw.known.get(h)!;
          mine(s);
          sw.receipts.set(h, { status: 1, effectiveGasPrice: sw.baseFeePerGas + sw.prio });
          sw.confirmedNonce.set(s.from, sw.nonceOf(s.from) + 1n);
          pendingMined.splice(pendingMined.indexOf(h), 1);
        }
      }
    };
    const drain = async (n: number) => {
      for (let i = 0; i < n; i++) {
        reshuffle();
        for (let k = 0; k < 3; k++) await settler.run().catch(() => undefined);
        minePending();
        await tickMarket();
        sw.nowMs += 10_000 + (i % 3 === 2 ? 130_000 : 0); // some gaps pass the stale-mark age
      }
    };

    let salt = 1n;
    for (let step = 0; step < steps; step++) {
      const x = R();
      if (x < 0.7) {
        const w = WALLETS[Math.floor(R() * WALLETS.length)];
        const order: OrderTuple = {
          salt: salt++,
          maker: w.address.toLowerCase() as Hex,
          marketId: BigInt(mid),
          option: Math.floor(R() * 3),
          isBuy: R() < 0.5,
          price: 30 + Math.floor(R() * 40),
          size: BigInt(2 + Math.floor(R() * 4)) * 10n * SH,
          expiration: nowS() + BigInt(3600 + Math.floor(R() * 80000)),
          nonce: 0n,
        };
        const signature = await w.signTypedData({ domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: CHAIN_ID, verifyingContract: EXCHANGE }, types: ORDER_TYPES, primaryType: 'Order', message: order });
        placed.set(orderHash(order, { chainId: CHAIN_ID, exchange: EXCHANGE }), order);
        reshuffle();
        await call('POST', '/orders', body(order, signature));
      } else if (x < 0.8 && placed.size > 0) {
        // an on-chain cancel
        const hs = [...placed.keys()];
        const h = hs[Math.floor(R() * hs.length)];
        const prev = sw.orders.get(h) ?? { filled: 0n, cancelled: false };
        sw.orders.set(h, { ...prev, cancelled: true });
        sw.block += 1n;
        sw.logCancelled(h, placed.get(h)!.maker, sw.block);
      }
      await drain(1 + Math.floor(R() * 3));
    }
    // quiesce with no faults
    faults = false;
    reshuffle();
    for (let i = 0; i < 6; i++) {
      sw.block += 1n;
      await drain(8);
      sw.nowMs += 200_000;
    }
    const rows = sql.exec<{ hash: string; size: string; filled: string; expiration: number; in_flight: number }>(`SELECT hash, size, filled, expiration, in_flight FROM orders`).toArray();
    for (const o of rows) {
      const c = sw.orders.get(o.hash as Hex) ?? { filled: 0n, cancelled: false };
      if (c.cancelled) v(`the book holds ${o.hash}, cancelled on chain`);
      if (BigInt(o.filled) !== c.filled) v(`the book holds ${o.hash} filled ${o.filled}, the chain says ${c.filled}`);
      if (o.in_flight > 0) v(`${o.hash} is still marked in flight after everything quiesced`);
    }
    const inBook = new Set(rows.map((o) => o.hash));
    for (const [h, o] of placed) {
      const c = sw.orders.get(h) ?? { filled: 0n, cancelled: false };
      if (!c.cancelled && c.filled < o.size && o.expiration > nowS() && !inBook.has(h) && c.filled > 0n) v(`${h} is partly filled on chain (${c.filled} of ${o.size}), live, and gone from the book`);
    }
  });
  return violations;
}

describe('adversary R39: market and settler under injected faults, judged against the chain', () => {
  for (let seed = 1; seed <= 12; seed++) {
    it(`seed ${seed}`, async () => {
      const v = await run(seed, 40);
      expect(v).toEqual([]);
    });
  }
});
