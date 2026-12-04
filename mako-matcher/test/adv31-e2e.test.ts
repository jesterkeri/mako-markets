// Adversary R31: the real market object and the real settler on ONE fake chain, driven by a seeded random sequence of
// orders, off-chain cancels and clock steps. A model of the book kept by the test judges every hand-off (valid for
// the contract, taker is the later order, price-time prefix, set only when strictly better than direct) and, once
// everything has settled, that no crossing pair is left and the market's book equals the model's.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { keccak256, toBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import type { OrderTuple } from '../src/abi';
import { migrate } from '../src/book';
import { decodeMatch, type WireProposal } from '../src/encode';
import type { Env } from '../src/env';
import { handleAlarm, handleRequest, type MarketDeps } from '../src/market';
import { DOMAIN_NAME, DOMAIN_VERSION, ORDER_TYPES, orderHash } from '../src/order';
import { Settler, SETTLER_SCHEMA } from '../src/settle';
import { heldHashes, isRefused, refusalsSince } from '../src/settler';
import { modelErrors, type MOrder } from './contract-model';
import { CHAIN_ID, EXCHANGE, makeFetch } from './fake';
import { rig, SettleWorld } from './settle-world';
import { body } from './vectors';

const SH = 1_000_000n;
const WALLETS = Array.from({ length: 6 }, (_, i) => privateKeyToAccount(keccak256(toBytes(`mako-matcher adv31 wallet ${i} (public label, controls nothing)`))));

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const STATS: string[] = [];
type M = { order: OrderTuple; hash: Hex; arrival: number; filled: bigint };

async function run(seed: number, steps: number): Promise<string[]> {
  const mid = String(7000 + seed);
  const stub = env.MARKET.get(env.MARKET.idFromName(mid));
  const violations: string[] = [];
  await runInDurableObject(stub, async (_i, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    for (const t of ['orders', 'meta', 'alerts', 'refused_drops', 'order_fills']) sql.exec(`DROP TABLE IF EXISTS ${t}`);
    migrate(sql);
    for (const s of SETTLER_SCHEMA) sql.exec(s);

    const sw = new SettleWorld();
    sw.markets.set(mid, { nOptions: 3, status: 1, tradingClose: 4_000_000_000n, positionCap: 10n ** 12n, feeRate: 0n });
    for (const a of WALLETS) {
      sw.setCash(a.address, 10n ** 15n);
      for (let o = 0; o < 3; o++) sw.setPosition(BigInt(mid), o, a.address, 10n ** 12n);
    }
    const r = rig(sw);
    r.over.K = 1_000_000n;
    const live = new Map<Hex, M>();
    let arrivals = 0;
    let handoffs = 0;
    const R = rng(seed);
    const nowS = () => BigInt(Math.floor(sw.nowMs / 1000));
    const rem = (m: M) => m.order.size - m.filled;
    const expire = () => {
      for (const [h, m] of live) if (m.order.expiration <= nowS()) live.delete(h);
    };
    const mo = (o: OrderTuple): MOrder => ({ maker: o.maker, marketId: o.marketId, option: o.option, isBuy: o.isBuy, price: o.price, size: o.size });
    const v = (msg: string) => violations.push(`seed ${seed}: ${msg}`);

    const check = (d: NonNullable<ReturnType<typeof decodeMatch>>, sent: boolean) => {
      const err = modelErrors(mo(d.taker), d.makers.map(mo), d.fills, d.takerFill, 3, () => false);
      if (err) v(`${sent ? 'sent' : 'simulated'} call is refused by the contract model: ${err}`);
      return err;
    };
    sw.sim = (d) => (d && check(d, false) ? { revert: { name: 'FillMismatch' } } : {});
    sw.onSend = (s) => {
      const d = decodeMatch(s.input)!;
      if (check(d, true)) return { revert: { name: 'FillMismatch' } };
      const parties = [d.taker, ...d.makers];
      const fills = [d.takerFill, ...d.fills];
      parties.forEach((o, i) => {
        const h = orderHash(o, { chainId: CHAIN_ID, exchange: EXCHANGE });
        const prev = sw.orders.get(h) ?? { filled: 0n, cancelled: false };
        if (prev.filled + fills[i] > o.size) v(`sent call overfills ${h}`);
        sw.orders.set(h, { filled: prev.filled + fills[i], cancelled: false });
        const m = live.get(h);
        if (m) m.filled += fills[i];
      });
      for (const [h, m] of live) if (rem(m) <= 0n) live.delete(h);
      return { status: 1 };
    };

    const call = async (method: string, path: string, b?: unknown) => {
      const req = new Request(`https://market${path}`, { method, headers: { 'x-market-id': mid }, body: b === undefined ? undefined : JSON.stringify(b) });
      return handleRequest(state, env as unknown as Env, req, mdeps);
    };
    const mdeps: MarketDeps = {
      fetch: makeFetch(sw),
      now: () => sw.nowMs,
      log: () => undefined,
      refusedToday: async (m) => isRefused(sql, m, sw.nowMs),
      refusalsSince: async (since) => refusalsSince(sql, since, sw.nowMs).map((x) => ({ maker: x.maker as Hex, day: x.day })),
      held: async () => new Set(heldHashes(sql)),
      async settle(b) {
        handoffs++;
        expire();
        const p = b as WireProposal;
        const wireOrder = (x: WireProposal['taker']): OrderTuple => ({ salt: BigInt(x.order.salt), maker: x.order.maker, marketId: BigInt(x.order.marketId), option: x.order.option, isBuy: x.order.isBuy, price: x.order.price, size: BigInt(x.order.size), expiration: BigInt(x.order.expiration), nonce: BigInt(x.order.nonce) });
        const tk = live.get(p.taker.hash);
        const mk = p.makers.map((x) => live.get(x.hash));
        if (!tk || mk.some((x) => !x)) v(`hand-off names an order that is not live in the model (cancelled, expired or filled): ${[p.taker.hash, ...p.makers.map((x) => x.hash)].filter((h) => !live.has(h)).join(',')}`);
        if (tk && !mk.some((x) => !x)) {
          const ms = mk as M[];
          for (const m of ms) if (m.arrival >= tk.arrival) v('a maker is not older than the taker');
          const fills = p.fills.map(BigInt);
          fills.forEach((f, i) => {
            if (f > rem(ms[i])) v('maker fill beyond its remaining');
          });
          if (BigInt(p.takerFill) > rem(tk)) v('taker fill beyond its remaining');
          const elig = [...live.values()]
            .filter((o) => o.arrival < tk.arrival && o.order.option === tk.order.option && o.order.isBuy !== tk.order.isBuy && o.order.maker !== tk.order.maker && (tk.order.isBuy ? o.order.price <= tk.order.price : o.order.price >= tk.order.price) && rem(o) > 0n && o.order.expiration > nowS())
            .sort((a, b) => (a.order.price !== b.order.price ? (tk.order.isBuy ? a.order.price - b.order.price : b.order.price - a.order.price) : a.arrival - b.arrival));
          if (p.kind === 'direct') {
            ms.forEach((m, i) => {
              if (elig[i]?.hash !== m.hash) v(`direct maker ${i} is not the ${i}th eligible order in price-time order`);
            });
            ms.slice(0, -1).forEach((m, i) => {
              if (fills[i] !== rem(m)) v(`direct maker ${i} is passed on with a partial fill`);
            });
            const last = ms.length - 1;
            if (fills[last] < rem(ms[last]) && fills.reduce((a, b) => a + b, 0n) !== rem(tk)) v('direct last maker part filled while the taker is not exhausted');
          } else if (elig.length > 0) {
            // taker's price: a mint pays 100 - sum, a merge receives it
            const sum = ms.reduce((a, m) => a + m.order.price, 0);
            const tp = 100 - sum;
            const best = elig[0].order.price;
            if (tk.order.isBuy ? tp >= best : tp <= best) v(`set match at ${tp} although a direct match at ${best} is available to the taker`);
          }
          void wireOrder;
        }
        const res = await settler.submit(b);
        return { accepted: res.accepted, reason: res.reason };
      },
    };
    r.over.report = async (m, b) => {
      const res = await handleRequest(state, env as unknown as Env, new Request('https://market/outcome', { method: 'POST', headers: { 'x-market-id': m }, body: JSON.stringify(b) }), mdeps);
      if (!res.ok) throw new Error('market refused the outcome');
    };
    const settler: Settler = r.settler(sql);

    const tickMarket = async () => {
      await state.storage.deleteAlarm();
      await handleAlarm(state, env as unknown as Env, mdeps);
    };
    const drain = async () => {
      let quiet = 0;
      for (let i = 0; i < 40 && quiet < 3; i++) {
        const before = { sent: sw.sent.length, hand: handoffs };
        for (let k = 0; k < 3; k++) await settler.run();
        await tickMarket();
        sw.nowMs += 10_000;
        expire();
        quiet = sw.sent.length === before.sent && handoffs === before.hand && !settler.hasWork() ? quiet + 1 : 0;
      }
    };
    const setOpp = (): string[] => {
      const out: string[] = [];
      const os = [...live.values()].filter((o) => rem(o) > 0n && o.order.expiration > nowS());
      for (const t of os) {
        const cand = [0, 1, 2].filter((x) => x !== t.order.option).map((opt) => os.filter((o) => o.order.option === opt && o.order.isBuy === t.order.isBuy && o.arrival < t.arrival && o.order.maker !== t.order.maker));
        if (cand.some((c) => c.length === 0)) continue;
        for (const a of cand[0]) for (const b of cand[1]) {
          const sum = a.order.price + b.order.price;
          if (sum > 100) continue;
          const tp = 100 - sum;
          if (t.order.isBuy ? tp <= t.order.price : tp >= t.order.price) out.push(`${t.order.isBuy ? 'mint' : 'merge'} taker ${t.order.price} (${t.arrival}) on option ${t.order.option} with ${a.order.price} (${a.arrival}) + ${b.order.price} (${b.arrival})`);
        }
      }
      return out;
    };
    const crossing = (): string[] => {
      const out: string[] = [];
      const os = [...live.values()].filter((o) => rem(o) > 0n && o.order.expiration > nowS());
      for (const b of os) for (const s of os) if (b.order.isBuy && !s.order.isBuy && b.order.option === s.order.option && b.order.maker !== s.order.maker && b.order.price >= s.order.price) out.push(`buy ${b.order.price} (${b.arrival}) x sell ${s.order.price} (${s.arrival}) on option ${b.order.option}`);
      return out;
    };

    let salt = 1n;
    for (let step = 0; step < steps; step++) {
      const x = R();
      if (x < 0.72) {
        const w = WALLETS[Math.floor(R() * WALLETS.length)];
        const order: OrderTuple = {
          salt: salt++,
          maker: w.address.toLowerCase() as Hex,
          marketId: BigInt(mid),
          option: Math.floor(R() * 3),
          isBuy: R() < 0.5,
          price: 25 + Math.floor(R() * 50),
          size: BigInt(1 + Math.floor(R() * 4)) * 10n * SH,
          expiration: nowS() + BigInt(R() < 0.15 ? 20 + Math.floor(R() * 200) : 3600 + Math.floor(R() * 80000)),
          nonce: 0n,
        };
        const signature = await w.signTypedData({ domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: CHAIN_ID, verifyingContract: EXCHANGE }, types: ORDER_TYPES, primaryType: 'Order', message: order });
        const hash = orderHash(order, { chainId: CHAIN_ID, exchange: EXCHANGE });
        // Booked in the model BEFORE the request, with the arrival the market will see (one request at a time).
        const arrival = ++arrivals;
        live.set(hash, { order, hash, arrival, filled: 0n });
        const res = await call('POST', '/orders', body(order, signature));
        const j = (await res.json()) as { ok?: boolean; booked?: boolean };
        if (!res.ok || j.booked === false) live.delete(hash);
      } else if (x < 0.82 && live.size > 0) {
        const hs = [...live.keys()];
        const h = hs[Math.floor(R() * hs.length)];
        const res = await call('DELETE', `/orders/${h}`);
        const j = (await res.json()) as { removed?: boolean; atRelease?: boolean };
        if (j.removed || j.atRelease) live.delete(h);
      } else {
        sw.nowMs += Math.floor(R() * 90_000);
        expire();
      }
      await drain();
      const so = setOpp();
      if (so.length > 0) v(`step ${step}: set match left after everything settled: ${so.slice(0, 3).join('; ')}`);
      const c = crossing();
      if (c.length > 0) v(`step ${step}: crossing pair left after everything settled: ${c.slice(0, 3).join('; ')}`);
      // the market's book equals the model's
      const rows = sql.exec<{ hash: string; size: string; filled: string; expiration: number }>(`SELECT hash, size, filled, expiration FROM orders`).toArray().filter((o) => BigInt(o.expiration) > nowS());
      const dbSet = new Map(rows.map((o) => [o.hash, BigInt(o.size) - BigInt(o.filled)]));
      for (const [h, m] of live) if (m.order.expiration > nowS() && dbSet.get(h) !== rem(m)) v(`step ${step}: model order ${h} remaining ${rem(m)} but the book has ${dbSet.get(h)}`);
      for (const h of dbSet.keys()) if (!live.has(h as Hex)) v(`step ${step}: the book holds ${h}, which the model dropped`);
      if (violations.length > 0) break;
      if (step === steps - 1) STATS.push(`seed ${seed}: sent ${sw.sent.length}, hand-offs ${handoffs}, live ${live.size}`);
    }
  });
  return violations;
}

describe('adversary R31: market and settler on one chain, random sequences judged by a model', () => {
  for (let seed = 1; seed <= 8; seed++) {
    // About 20 s a seed alone on this machine; two at once passed the 30 s default (timing only, assertions unchanged).
    it(`seed ${seed}`, { timeout: 120_000 }, async () => {
      const v = await run(seed, 60);
      expect(v).toEqual([]);
    });
  }
});
