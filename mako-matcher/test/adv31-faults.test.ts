// Adversary R31: as adv31-e2e, with faults. The settler's node and the market's node fail at random for a while, a
// hand-off answer is lost after the settler took it, the settler's reports to the market fail, simulations drop a
// party (InsufficientCash), makers cancel on chain and bump their nonce. After the faults stop and everything has
// settled the model must still equal the market's book and no crossing pair may be left.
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

type M = { order: OrderTuple; hash: Hex; arrival: number; filled: bigint };

async function run(seed: number, steps: number): Promise<string[]> {
  const mid = String(8000 + seed);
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
    const nonceOf = new Map<Hex, bigint>();
    let arrivals = 0;
    let handoffs = 0;
    let faulty = false;
    let victim: Hex | null = null;
    const R = rng(seed);
    const nowS = () => BigInt(Math.floor(sw.nowMs / 1000));
    const rem = (m: M) => m.order.size - m.filled;
    const expire = () => {
      for (const [h, m] of live) if (m.order.expiration <= nowS()) live.delete(h);
    };
    const mo = (o: OrderTuple): MOrder => ({ maker: o.maker, marketId: o.marketId, option: o.option, isBuy: o.isBuy, price: o.price, size: o.size });
    const events: string[] = [];
    const v = (msg: string) => violations.push(`seed ${seed}: ${msg}` + (msg.includes('0x') ? ` | ${events.filter((e) => msg.split(' ').some((t) => t.startsWith('0x') && e.includes(t.slice(0, 12)))).join(' | ')}` : ''));
    const hashOf = (o: OrderTuple) => orderHash(o, { chainId: CHAIN_ID, exchange: EXCHANGE });

    const check = (d: NonNullable<ReturnType<typeof decodeMatch>>, sent: boolean) => {
      const err = modelErrors(mo(d.taker), d.makers.map(mo), d.fills, d.takerFill, 3, () => false);
      if (err) v(`${sent ? 'sent' : 'simulated'} call is refused by the contract model: ${err}`);
      return err;
    };
    // the chain's own refusals of a call: a cancelled order, a nonce bump, an order filled beyond its size
    const chainRevert = (d: NonNullable<ReturnType<typeof decodeMatch>>): { name: string; args: unknown[] } | null => {
      const parties = [d.taker, ...d.makers];
      const fills = [d.takerFill, ...d.fills];
      for (let i = 0; i < parties.length; i++) {
        const h = hashOf(parties[i]);
        const st = sw.orders.get(h) ?? { filled: 0n, cancelled: false };
        if (st.cancelled) return { name: 'OrderCancelled', args: [h] };
        if (parties[i].nonce !== (sw.nonces.get(parties[i].maker.toLowerCase() as Hex) ?? 0n)) return { name: 'NonceMismatch', args: [h] };
        if (st.filled + fills[i] > parties[i].size) return { name: 'Overfill', args: [h] };
      }
      return null;
    };
    sw.sim = (d) => {
      if (!d) return {};
      if (check(d, false)) return { revert: { name: 'FillMismatch' } };
      const c = chainRevert(d);
      if (c) return { revert: c };
      if (victim === null && R() < 0.1) {
        const parties = [d.taker, ...d.makers];
        const p = parties[Math.floor(R() * parties.length)];
        victim = hashOf(p);
        events.push(`${victim.slice(0, 12)} victim of InsufficientCash`);
        return { revert: { name: 'InsufficientCash', args: [victim] } };
      }
      return {};
    };
    sw.onSend = (s) => {
      const d = decodeMatch(s.input)!;
      if (check(d, true)) return { revert: { name: 'FillMismatch' } };
      const c = chainRevert(d);
      if (c) return { revert: c };
      const parties = [d.taker, ...d.makers];
      const fills = [d.takerFill, ...d.fills];
      parties.forEach((o, i) => {
        const h = hashOf(o);
        const prev = sw.orders.get(h) ?? { filled: 0n, cancelled: false };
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
      refusedToday: async (m) => {
        if (faulty && R() < 0.15) throw new Error('down');
        return isRefused(sql, m, sw.nowMs);
      },
      refusalsSince: async (since) => {
        if (faulty && R() < 0.15) throw new Error('down');
        return refusalsSince(sql, since, sw.nowMs).map((x) => ({ maker: x.maker as Hex, day: x.day }));
      },
      held: async () => new Set(heldHashes(sql)),
      async settle(b) {
        handoffs++;
        expire();
        const p = b as WireProposal;
        const tk = live.get(p.taker.hash);
        const mk = p.makers.map((x) => live.get(x.hash));
        if (!tk || mk.some((x) => !x)) v(`hand-off names an order that is not live in the model (cancelled, expired or filled): ${[p.taker.hash, ...p.makers.map((x) => x.hash)].filter((h) => !live.has(h as Hex)).join(',')}`);
        if (tk && !mk.some((x) => !x)) {
          const ms = mk as M[];
          for (const m of ms) if (m.arrival >= tk.arrival) v('a maker is not older than the taker');
          const fills = p.fills.map(BigInt);
          fills.forEach((f, i) => {
            if (f > rem(ms[i])) v('maker fill beyond its remaining');
          });
          if (BigInt(p.takerFill) > rem(tk)) v('taker fill beyond its remaining');
        }
        const res = await settler.submit(b);
        if (res.accepted && faulty && R() < 0.25) throw new Error('the answer was lost');
        return { accepted: res.accepted, reason: res.reason };
      },
    };
    r.over.report = async (m, b) => {
      if (faulty && R() < 0.3) throw new Error('report lost');
      // an InsufficientCash victim is dropped when its outcome is applied
      events.push(`outcome ${JSON.stringify(b)}`);
      const res = await handleRequest(state, env as unknown as Env, new Request('https://market/outcome', { method: 'POST', headers: { 'x-market-id': m }, body: JSON.stringify(b) }), mdeps);
      if (!res.ok) throw new Error('market refused the outcome');
      if (victim !== null && (b.dropped ?? []).some((d) => d.hash === victim)) {
        live.delete(victim);
        victim = null;
      }
    };
    const settler: Settler = r.settler(sql);

    const tickMarket = async () => {
      await state.storage.deleteAlarm();
      await handleAlarm(state, env as unknown as Env, mdeps);
    };
    const drain = async () => {
      // a stretch with faults, then a clean one
      for (let phase = 0; phase < 2; phase++) {
        faulty = phase === 0 && fault;
        sw.fail = faulty ? () => (R() < 0.12 ? (['down', 'rate', 'garbage'] as const)[Math.floor(R() * 3)] : null) : null;
        let quiet = 0;
        for (let i = 0; i < (phase === 0 ? 8 : 60) && quiet < 3; i++) {
          const before = { sent: sw.sent.length, hand: handoffs };
          if (conc) await Promise.all([(async () => { for (let k = 0; k < 3; k++) await settler.run(); })(), tickMarket()]);
          else {
            for (let k = 0; k < 3; k++) await settler.run();
            await tickMarket();
          }
          sw.nowMs += 10_000;
          expire();
          quiet = !faulty && sw.sent.length === before.sent && handoffs === before.hand && !settler.hasWork() ? quiet + 1 : 0;
        }
        if (!fault) break;
      }
      faulty = false;
      sw.fail = null;
    };
    const fault = true;
    const conc = true;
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
      if (x < 0.66) {
        const w = WALLETS[Math.floor(R() * WALLETS.length)];
        const maker = w.address.toLowerCase() as Hex;
        const order: OrderTuple = {
          salt: salt++,
          maker,
          marketId: BigInt(mid),
          option: Math.floor(R() * 3),
          isBuy: R() < 0.5,
          price: 25 + Math.floor(R() * 50),
          size: BigInt(1 + Math.floor(R() * 4)) * 10n * SH,
          expiration: nowS() + BigInt(R() < 0.15 ? 20 + Math.floor(R() * 200) : 3600 + Math.floor(R() * 80000)),
          nonce: nonceOf.get(maker) ?? 0n,
        };
        const signature = await w.signTypedData({ domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: CHAIN_ID, verifyingContract: EXCHANGE }, types: ORDER_TYPES, primaryType: 'Order', message: order });
        const hash = hashOf(order);
        const arrival = ++arrivals;
        live.set(hash, { order, hash, arrival, filled: 0n });
        faulty = fault && R() < 0.3;
        sw.fail = faulty ? () => (R() < 0.12 ? (['down', 'rate', 'garbage'] as const)[Math.floor(R() * 3)] : null) : null;
        const [res] = conc ? await Promise.all([call('POST', '/orders', body(order, signature)), tickMarket(), settler.run()]) : [await call('POST', '/orders', body(order, signature))];
        faulty = false;
        sw.fail = null;
        const j = (await res.json()) as { ok?: boolean; booked?: boolean; code?: string };
        events.push(`${hash.slice(0, 12)} POST ${res.status} ${JSON.stringify(j)}`);
        if (!res.ok || j.booked === false) live.delete(hash);
      } else if (x < 0.74 && live.size > 0) {
        const hs = [...live.keys()];
        const h = hs[Math.floor(R() * hs.length)];
        const res = await call('DELETE', `/orders/${h}`);
        const j = (await res.json()) as { removed?: boolean; atRelease?: boolean };
        if (j.removed || j.atRelease) live.delete(h);
      } else if (x < 0.81 && live.size > 0) {
        // a cancel on chain, read by the market's next tick
        const hs = [...live.keys()];
        const h = hs[Math.floor(R() * hs.length)];
        const m = live.get(h)!;
        sw.orders.set(h, { filled: sw.orders.get(h)?.filled ?? 0n, cancelled: true });
        sw.block += 1n;
        sw.logCancelled(h, m.order.maker, sw.block);
        live.delete(h);
      } else if (x < 0.85) {
        // a nonce bump: every order of that wallet dies
        const w = WALLETS[Math.floor(R() * WALLETS.length)];
        const maker = w.address.toLowerCase() as Hex;
        const n = (nonceOf.get(maker) ?? 0n) + 1n;
        nonceOf.set(maker, n);
        sw.nonces.set(maker, n);
        sw.block += 1n;
        sw.logNonce(maker, n, sw.block);
        for (const [h, m] of live) if (m.order.maker === maker) live.delete(h);
      } else {
        sw.nowMs += Math.floor(R() * 90_000);
        expire();
      }
      await drain();
      const so = setOpp();
      if (so.length > 0) v(`step ${step}: set match left after everything settled: ${so.slice(0, 3).join('; ')}`);
      const c = crossing();
      if (c.length > 0) v(`step ${step}: crossing pair left after everything settled: ${c.slice(0, 3).join('; ')}`);
      const rows = sql.exec<{ hash: string; size: string; filled: string; expiration: number }>(`SELECT hash, size, filled, expiration FROM orders`).toArray().filter((o) => BigInt(o.expiration) > nowS());
      const dbSet = new Map(rows.map((o) => [o.hash, BigInt(o.size) - BigInt(o.filled)]));
      for (const [h, m] of live) if (m.order.expiration > nowS() && dbSet.get(h) !== rem(m)) v(`step ${step}: model order ${h} remaining ${rem(m)} but the book has ${dbSet.get(h)}`);
      for (const h of dbSet.keys()) if (!live.has(h as Hex)) v(`step ${step}: the book holds ${h}, which the model dropped`);
      if (violations.length > 0) break;
    }
  });
  return violations;
}

describe('adversary R31: faults (nodes down, lost answers, lost reports, drops, chain cancels, nonce bumps)', () => {
  for (let seed = 1; seed <= 12; seed++) {
    // About 20 s a seed alone on this machine; two at once passed the 30 s default (timing only, assertions unchanged).
    it(`seed ${seed}`, { timeout: 120_000 }, async () => {
      const v = await run(seed, 60);
      expect(v).toEqual([]);
    });
  }
});
