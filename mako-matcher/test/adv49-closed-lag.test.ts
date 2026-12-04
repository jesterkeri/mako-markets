// Adversary R49. Plan 6.2 revert table: `TradingClosed | That market stops matching. Its orders can never fill and are
// removed as closed`. The contract reverts TradingClosed when `block.timestamp >= _markets[m].tradingClose`, and for a
// market it does not know yet the stored close is 0, so a node that has not seen the market's creation block answers
// TradingClosed for a market that is open for days.
//
// The settler's simulation goes to a load-balanced provider (the premise of R40 to R48). Every other drop that rests on a
// simulation a lagging node can show wrongly needs a second sighting (R44, R46), but TradingClosed alone is believed on
// the first: the settler sends `closed: true`, and the market object's `applyOutcome` runs `deleteAll`, deleting every
// valid, live, correctly signed order of the market. The proposal carries the close the market read on chain
// (`tradingClose`, hours away here), so the settler holds the evidence that the simulation is the one that is wrong.
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { migrate, insertOrder, countOrders } from '../src/book';
import { applyOutcome } from '../src/outcome';
import { NOW_MS } from './fake';
import { DIRECT, drive, withSettler } from './settle-helpers';

const NOW_S = Math.floor(NOW_MS / 1000);

async function settleWithTradingClosedSimulation(tradingClose: string) {
  return withSettler(async (sql, r, mk) => {
    // the node that answers the simulation has not seen the market: the contract's answer is TradingClosed
    r.w.sim = () => ({ revert: { name: 'TradingClosed' } });
    const p = DIRECT();
    p.tradingClose = tradingClose;
    await drive(mk(sql), p);
    return { sent: r.w.sent.length, outcomes: r.outcomes.map((o) => o.body) };
  });
}

describe('adversary R49: one lagging simulation must not close a whole market', () => {
  it('control: a close that has really passed (by the settler\'s own clock) is reported as closed', async () => {
    const d = await settleWithTradingClosedSimulation(String(NOW_S - 5));
    expect(d.sent).toBe(0);
    expect(d.outcomes).toHaveLength(1);
    expect(d.outcomes[0].closed).toBe(true);
  });

  it('a close 11 days away on the proposal, a simulation that says TradingClosed: no closed outcome on the first sighting', async () => {
    const d = await settleWithTradingClosedSimulation(String(NOW_S + 11 * 86_400));
    expect(d.sent).toBe(0);
    expect(d.outcomes).toHaveLength(1);
    // the plan removes a market's orders as closed only for a close that has come; here the proposal itself says it has not
    expect(d.outcomes[0].closed, 'a simulation answered by a node that does not know the market closed it for good').toBeUndefined();
  });

  it('the effect on the market: the book keeps its orders', async () => {
    const d = await settleWithTradingClosedSimulation(String(NOW_S + 11 * 86_400));
    const out = d.outcomes[0];
    const stub = env.MARKET.get(env.MARKET.idFromName('adv49-closed'));
    const left = await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      for (const t of ['orders', 'meta', 'alerts', 'refused_drops', 'order_fills', 'cancelled_orders', 'outcomes_seen']) sql.exec(`DROP TABLE IF EXISTS ${t}`);
      migrate(sql);
      // two valid live orders, as the settler's proposal named them
      const p = DIRECT();
      for (const rec of [p.taker, p.makers[0]]) {
        insertOrder(
          sql,
          { salt: BigInt(rec.order.salt), maker: rec.order.maker, marketId: BigInt(rec.order.marketId), option: rec.order.option, isBuy: rec.order.isBuy, price: rec.order.price, size: BigInt(rec.order.size), expiration: BigInt(rec.order.expiration), nonce: BigInt(rec.order.nonce) },
          rec.hash,
          rec.signature,
          0n,
          0n,
          NOW_MS,
        );
      }
      applyOutcome(sql, { ...out, id: `${'a'.repeat(32)}-1` }, () => undefined, NOW_MS);
      return countOrders(sql);
    });
    expect(left, 'every order of an open market was deleted as closed').toBe(2);
  });
});
