// Adversary R31: plan 6.2 revert table, row "Expired(hash) ...: The expiry, sizes, parties and prices are all signed and
// visible to the matcher, so these are matcher errors", and plan 6.3: a sent revert costs the operator the whole gas
// limit (Monad charges the limit). Intake accepts any expiration above now (0 < expiration <= now + 7 days), nothing
// downstream keeps a margin, and `Expired` is counted against nobody. So a maker whose order expires a second after it
// is matched makes the operator pay for a reverted settlement, for free, every time, until K or C stops all settlement
// for the day.
//
// The real market object and the real settler share one fake chain. The chain includes a sent transaction
// INCLUSION_MS after the settler simulated it (Monad's 0.4 s blocks plus the settler's reads between the simulation and
// the send) and, like the contract, reverts `Expired` when block.timestamp > expiration. The simulation sees the clock
// at the time it runs. Whatever the fix (intake margin, matcher margin, settler margin), no reverted settlement may be
// paid for an order that was already about to expire.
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
const INCLUSION_MS = 2_000;
const MAKER = privateKeyToAccount(keccak256(toBytes('mako-matcher adv31 expiry maker (public label, controls nothing)')));
const TAKER = privateKeyToAccount(keccak256(toBytes('mako-matcher adv31 expiry taker (public label, controls nothing)')));

/// A resting sell and a crossing buy that expires `takerLifeS` seconds after the clock now. Returns the settlements
/// the chain refused and the ones it took.
async function play(takerLifeS: number, mid: string): Promise<{ sent: number; reverted: number; settled: number }> {
  const stub = env.MARKET.get(env.MARKET.idFromName(mid));
  let out = { sent: 0, reverted: 0, settled: 0 };
  await runInDurableObject(stub, async (_i, state) => {
    const sql = state.storage.sql;
    await state.storage.deleteAlarm();
    for (const t of ['orders', 'meta', 'alerts', 'refused_drops', 'order_fills']) sql.exec(`DROP TABLE IF EXISTS ${t}`);
    migrate(sql);
    for (const s of SETTLER_SCHEMA) sql.exec(s);
    const sw = new SettleWorld();
    sw.markets.set(mid, { nOptions: 3, status: 1, tradingClose: 4_000_000_000n, positionCap: 10n ** 12n, feeRate: 0n });
    for (const a of [MAKER, TAKER]) {
      sw.setCash(a.address, 10n ** 15n);
      sw.setPosition(BigInt(mid), 0, a.address, 10n ** 12n);
    }
    const r = rig(sw);
    r.over.K = 1_000_000n;
    const hashOf = (o: OrderTuple) => orderHash(o, { chainId: CHAIN_ID, exchange: EXCHANGE });
    const expired = (d: NonNullable<ReturnType<typeof decodeMatch>>, atMs: number) => [d.taker, ...d.makers].find((o) => BigInt(Math.floor(atMs / 1000)) > o.expiration);
    sw.sim = (d) => {
      const e = d && expired(d, sw.nowMs);
      return e ? { revert: { name: 'Expired', args: [hashOf(e)] } } : {};
    };
    sw.onSend = (s) => {
      const e = expired(decodeMatch(s.input)!, sw.nowMs + INCLUSION_MS);
      return e ? { revert: { name: 'Expired', args: [hashOf(e)] } } : { status: 1 };
    };
    const mdeps: MarketDeps = {
      fetch: makeFetch(sw),
      now: () => sw.nowMs,
      log: () => undefined,
      refusedToday: async (m) => isRefused(sql, m, sw.nowMs),
      refusalsSince: async (since) => refusalsSince(sql, since, sw.nowMs).map((x) => ({ maker: x.maker as Hex, day: x.day })),
      held: async () => new Set(heldHashes(sql)),
      settle: async (b) => {
        const res = await settler.submit(b);
        return { accepted: res.accepted, reason: res.reason };
      },
    };
    r.over.report = async (m, b) => {
      const res = await handleRequest(state, env as unknown as Env, new Request('https://market/outcome', { method: 'POST', headers: { 'x-market-id': m }, body: JSON.stringify(b) }), mdeps);
      if (!res.ok) throw new Error('market refused the outcome');
    };
    const settler: Settler = r.settler(sql);
    const nowS = BigInt(Math.floor(sw.nowMs / 1000));
    let salt = 1n;
    const place = async (a: typeof MAKER, isBuy: boolean, price: number, life: number) => {
      const order: OrderTuple = { salt: salt++, maker: a.address.toLowerCase() as Hex, marketId: BigInt(mid), option: 0, isBuy, price, size: 10n * SH, expiration: nowS + BigInt(life), nonce: 0n };
      const signature = await a.signTypedData({ domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: CHAIN_ID, verifyingContract: EXCHANGE }, types: ORDER_TYPES, primaryType: 'Order', message: order });
      const req = new Request('https://market/orders', { method: 'POST', headers: { 'x-market-id': mid }, body: JSON.stringify(body(order, signature)) });
      return handleRequest(state, env as unknown as Env, req, mdeps);
    };
    expect((await place(MAKER, false, 40, 86_400)).status).toBe(200);
    await place(TAKER, true, 60, takerLifeS); // may be refused by a fix; that is fine
    for (let i = 0; i < 4; i++) {
      for (let k = 0; k < 3; k++) await settler.run();
      await state.storage.deleteAlarm();
      await handleAlarm(state, env as unknown as Env, mdeps);
    }
    const log = sql.exec<{ status: string }>(`SELECT status FROM send_log`).toArray();
    out = { sent: log.length, reverted: log.filter((x) => x.status === 'reverted').length, settled: log.filter((x) => x.status === 'settled').length };
  });
  return out;
}

describe('adversary R31: an order about to expire is not matched into a transaction that will revert Expired', () => {
  it('control: a crossing buy with a day left settles', async () => {
    const r = await play(86_400, '9101');
    expect(r.settled).toBe(1);
    expect(r.reverted).toBe(0);
  });

  it('a crossing buy that expires one second after it arrives costs the operator no reverted settlement', async () => {
    const r = await play(1, '9102');
    expect(r.reverted).toBe(0);
  });
});
