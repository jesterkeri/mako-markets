// Adversary R43: the settler's simulation is answered by a node that is one block behind (a load-balanced provider:
// the code's own comment in market.ts readCancels names the same premise). The maker bumped its nonce to 1 at block B
// and signed a nonce-1 order; the node that runs debug_traceCall is still at B - 1, where the maker's nonce is 0, so the
// simulated call reverts NonceMismatch(<that order's hash>). The settler reports the order dropped with reason `nonce`,
// and the market deletes it and every older-nonce order of that maker (outcome.ts: deleteBelowNonce(ord.nonce + 1)).
// The chain (latest block, which intake and every other read see) says the order is live: nonce 1 is the maker's
// current nonce, it is not cancelled and not filled. "An order removed from the book that the chain and the plan say is
// still live" (brief). Plan 6.2 table row `NonceMismatch(hash)`: drops "for a nonce bump", i.e. when the chain's nonce
// is above the order's; here it is not.
// The fake node models the lag as the real one would: its older block shows the maker at nonce 0, and every other
// answer (nonces at latest, logs, cash) is the later block's.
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
import { SETTLER_SCHEMA } from '../src/settle';
import { heldHashes, isRefused, refusalsSince } from '../src/settler';
import { CHAIN_ID, EXCHANGE, makeFetch } from './fake';
import { rig, SettleWorld } from './settle-world';
import { body } from './vectors';

const SH = 1_000_000n;
const acct = (label: string) => privateKeyToAccount(keccak256(toBytes(`mako-matcher adv43 ${label} (public label, controls nothing)`)));

async function scenario(lag: boolean) {
  {
    const stub = env.MARKET.get(env.MARKET.idFromName('1'));
    let diag = { cancelled: false, filled: 0n, booked: false, sent: 0, outcomes: '', orders: 0 as unknown };
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      await state.storage.deleteAlarm();
      for (const t of ['orders', 'meta', 'alerts', 'refused_drops', 'order_fills', 'cancelled_orders', 'outcomes_seen']) sql.exec(`DROP TABLE IF EXISTS ${t}`);
      migrate(sql);
      for (const s of SETTLER_SCHEMA) sql.exec(s);

      const sw = new SettleWorld();
      const maker = acct('maker');
      const taker = acct('taker');
      const nowS = BigInt(Math.floor(sw.nowMs / 1000));
      // the maker's on-chain nonce is 1 at the latest block (it called incrementNonce once)
      sw.nonces.set(maker.address.toLowerCase() as Hex, 1n);
      sw.setPosition(1n, 0, maker.address, 1000n * SH);
      sw.setCash(taker.address, 10n ** 12n);
      const r = rig(sw);
      r.over.K = 1_000n;

      const sign = (a: ReturnType<typeof acct>, o: OrderTuple) => a.signTypedData({ domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: CHAIN_ID, verifyingContract: EXCHANGE }, types: ORDER_TYPES, primaryType: 'Order', message: o });
      const makerOrder: OrderTuple = { salt: 1n, maker: maker.address.toLowerCase() as Hex, marketId: 1n, option: 0, isBuy: false, price: 40, size: 100n * SH, expiration: nowS + 86_400n, nonce: 1n };
      const takerOrder: OrderTuple = { salt: 2n, maker: taker.address.toLowerCase() as Hex, marketId: 1n, option: 0, isBuy: true, price: 50, size: 100n * SH, expiration: nowS + 86_400n, nonce: 0n };
      const makerHash = orderHash(makerOrder, { chainId: CHAIN_ID, exchange: EXCHANGE });

      // the first simulation is answered by the lagging node (maker's nonce 0 there); every later one by the current node
      let lagging = lag;
      sw.sim = (d) => {
        if (lagging && d) {
          lagging = false;
          return { revert: { name: 'NonceMismatch', args: [makerHash] } };
        }
        return {};
      };
      // Fix of R43 (harness, disclosed): a mined match fills its orders on chain, as in adv31-e2e; SettleWorld leaves
      // that to each test, and without it the oracle below read 0 for an order that settled.
      sw.onSend = (s) => {
        const m = decodeMatch(s.input)!;
        [m.taker, ...m.makers].forEach((o, i) => {
          const h = orderHash(o, { chainId: CHAIN_ID, exchange: EXCHANGE });
          const prev = sw.orders.get(h) ?? { filled: 0n, cancelled: false };
          sw.orders.set(h, { ...prev, filled: prev.filled + [m.takerFill, ...m.fills][i] });
        });
        return { status: 1 };
      };

      const mdeps: MarketDeps = {
        fetch: makeFetch(sw),
        now: () => sw.nowMs,
        log: () => undefined,
        refusedToday: async (m) => isRefused(sql, m, sw.nowMs),
        refusalsSince: async (since) => refusalsSince(sql, since, sw.nowMs).map((x) => ({ maker: x.maker as Hex, day: x.day })),
        held: async () => new Set(heldHashes(sql)),
        async settle(b) {
          const res = await settler.submit(b);
          return { accepted: res.accepted, reason: res.reason };
        },
      };
      r.over.report = async (m, b) => {
        r.outcomes.push({ marketId: m, body: b });
        const res = await handleRequest(state, env as unknown as Env, new Request('https://market/outcome', { method: 'POST', headers: { 'x-market-id': m }, body: JSON.stringify(b) }), mdeps);
        if (!res.ok) throw new Error('market refused the outcome');
      };
      const settler = r.settler(sql);
      const call = (method: string, path: string, b?: unknown) =>
        handleRequest(state, env as unknown as Env, new Request(`https://market${path}`, { method, headers: { 'x-market-id': '1' }, body: b === undefined ? undefined : JSON.stringify(b) }), mdeps);

      expect((await call('POST', '/orders', body(makerOrder, await sign(maker, makerOrder)))).status).toBe(200);
      expect((await call('POST', '/orders', body(takerOrder, await sign(taker, takerOrder)))).status).toBe(200);

      // let everything settle: settler runs, market ticks, clock moves
      for (let i = 0; i < 12; i++) {
        for (let k = 0; k < 3; k++) await settler.run();
        await state.storage.deleteAlarm();
        await handleAlarm(state, env as unknown as Env, mdeps);
        sw.nowMs += 10_000;
      }

      // the chain's verdict on the maker's order: live (nonce current, not cancelled), so it is either still booked or it filled
      const chainOrder = sw.orders.get(makerHash) ?? { filled: 0n, cancelled: false };
      const booked = sql.exec(`SELECT 1 FROM orders WHERE hash = ?`, makerHash).toArray().length > 0;
      diag = { cancelled: chainOrder.cancelled, filled: chainOrder.filled, booked, sent: sw.sent.length, outcomes: JSON.stringify(r.outcomes.map((o) => ({ dropped: o.body.dropped, applied: o.body.applied?.length }))), orders: sql.exec(`SELECT COUNT(*) AS n FROM orders`).one().n };
    });
    return diag;
  }
}

describe('adversary R43: a lagging simulation node must not delete a live order', () => {
  it('control: with an up-to-date node the match settles', async () => {
    const d = await scenario(false);
    expect(d.sent, JSON.stringify(d, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).toBe(1);
  });

  it('NonceMismatch from a node that has not seen the maker\'s nonce bump leaves the order on the book', async () => {
    const d = await scenario(true);
    // the chain's verdict on the maker's order: live (nonce current, not cancelled), so it is either still booked or it filled
    expect(d.cancelled).toBe(false);
    expect(d.booked || d.filled > 0n, JSON.stringify(d, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).toBe(true);
  });
});
