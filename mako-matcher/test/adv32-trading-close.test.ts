// Adversary R32: the real market object and the real settler on one fake chain. A market is a second from its
// tradingClose when two crossing orders arrive. Intake reads tradingClose (marketOf) and accepts both, the match is
// simulated against a block still before the close, and the sent transaction lands after it: the contract reverts
// TradingClosed (matchOrders step 3) and Monad charges the operator the whole gas limit. Nothing is signed that
// names it, nobody is counted for it, and a user pays nothing to place the two orders (off chain).
// The matcher read the closing time and knows its own clock, so it can foresee this (plan 6.2 win list: "a reverted
// settlement the matcher or settler could have foreseen"), the way R31 foresaw an order expiring seconds later.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/book';
import type { WireProposal } from '../src/encode';
import type { Env } from '../src/env';
import { handleAlarm, handleRequest, type MarketDeps } from '../src/market';
import { orderHash } from '../src/order';
import { SETTLER_SCHEMA } from '../src/settle';
import { heldHashes, isRefused, refusalsSince } from '../src/settler';
import type { OrderTuple } from '../src/abi';
import { EXCHANGE, makeFetch, NOW_MS } from './fake';
import { rig, SettleWorld } from './settle-world';
import { V, body, signWithKey } from './vectors';

const NOW_S = BigInt(Math.floor(NOW_MS / 1000));
/// How long after the settler signs a transaction its block carries a timestamp (Monad block time is 0.4 s; 1.5 s is
/// generous toward the code under test, not harsh).
const LANDING_MS = 1_500;

async function scenario(closeInS: bigint) {
  const mid = `32${closeInS}`;
  const stub = env.MARKET.get(env.MARKET.idFromName(mid));
  const out = { sent: 0, closedReverts: 0, handoffs: 0 };
  await runInDurableObject(stub, async (_i, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    for (const t of ['orders', 'meta', 'alerts', 'refused_drops', 'order_fills']) sql.exec(`DROP TABLE IF EXISTS ${t}`);
    migrate(sql);
    for (const s of SETTLER_SCHEMA) sql.exec(s);

    const sw = new SettleWorld();
    const close = NOW_S + closeInS;
    sw.markets.set(mid, { nOptions: 3, status: 1, tradingClose: close, positionCap: 10n ** 12n, feeRate: 0n });
    const closed = () => BigInt(Math.floor(sw.nowMs / 1000)) >= close;
    // the node simulates against the latest block (before the close) and a sent call lands LANDING_MS later
    sw.sim = () => (closed() ? { revert: { name: 'TradingClosed' } } : {});
    sw.onSend = () => {
      if (BigInt(Math.floor((sw.nowMs + LANDING_MS) / 1000)) >= close) {
        out.closedReverts++;
        return { revert: { name: 'TradingClosed' } };
      }
      return { status: 1 };
    };
    const r = rig(sw);
    r.over.K = 1_000_000n;

    const mdeps: MarketDeps = {
      fetch: makeFetch(sw),
      now: () => sw.nowMs,
      log: () => undefined,
      refusedToday: async (m) => isRefused(sql, m, sw.nowMs),
      refusalsSince: async (since) => refusalsSince(sql, since, sw.nowMs).map((x) => ({ maker: x.maker as Hex, day: x.day })),
      held: async () => new Set(heldHashes(sql)),
      async settle(b) {
        out.handoffs++;
        const res = await settler.submit(b as WireProposal);
        return { accepted: res.accepted, reason: res.reason };
      },
    };
    r.over.report = async (m, b) => {
      const res = await handleRequest(state, env as unknown as Env, new Request('https://market/outcome', { method: 'POST', headers: { 'x-market-id': m }, body: JSON.stringify(b) }), mdeps);
      if (!res.ok) throw new Error('market refused the outcome');
    };
    const settler = r.settler(sql);
    const call = (method: string, path: string, b?: unknown) =>
      handleRequest(state, env as unknown as Env, new Request(`https://market${path}`, { method, headers: { 'x-market-id': mid }, body: b === undefined ? undefined : JSON.stringify(b) }), mdeps);

    const mk = async (key: string, isBuy: boolean, price: number, salt: bigint): Promise<{ order: OrderTuple; hash: Hex; signature: Hex }> => {
      const order: OrderTuple = { salt, maker: V.keys[key].address.toLowerCase() as Hex, marketId: BigInt(mid), option: 0, isBuy, price, size: 10_000_000n, expiration: NOW_S + 86_400n, nonce: 0n };
      return { order, hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }), signature: await signWithKey(key, order) };
    };
    const ask = await mk('eoaMaker1', false, 50, 3201n);
    const bid = await mk('eoaTaker', true, 60, 3202n);
    sw.setPosition(BigInt(mid), 0, ask.order.maker, 10n ** 12n);
    sw.setCash(bid.order.maker, 10n ** 12n);
    for (const o of [ask, bid]) {
      const res = await call('POST', '/orders', body(o.order, o.signature));
      expect(res.status).toBe(200); // intake accepted: the close is still a second away
    }
    for (let i = 0; i < 4; i++) {
      await settler.run();
      await state.storage.deleteAlarm();
      await handleAlarm(state, env as unknown as Env, mdeps);
    }
    out.sent = sw.sent.length;
  });
  return out;
}

describe('adversary R32: no settlement is sent into a market that closes before it can land', () => {
  it('control: the close is an hour away, the match is handed over and sent once', async () => {
    const o = await scenario(3600n);
    expect(o.sent).toBe(1);
    expect(o.closedReverts).toBe(0);
  });

  it('the close is one second away: nothing is sent, so the operator pays for no TradingClosed revert', async () => {
    const o = await scenario(1n);
    expect(o.closedReverts).toBe(0);
    expect(o.sent).toBe(0);
  });
});
