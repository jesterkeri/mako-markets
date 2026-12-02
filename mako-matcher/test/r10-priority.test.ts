// Codex MATCHER R10 F1: a pass reads the book, then awaits its chain and refusal reads. An older order that comes back
// on the book during those reads (its match released, or part filled) was missing from the pass's copy, so the pass
// handed off a proposal that took ahead of it: a newer ask took a waiting bid at the bid's price while the older,
// cheaper ask was free again. A pass now hands off nothing when an order came back on the book while it read, and the
// next pass proposes from the book as it is.
// R9 F2 decision: since R29 every pass tries every waiting booking, so one request's pass may hand off another booking;
// each request reports a hand-off only when its own booking is in it.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { OrderTuple } from '../src/abi';
import { applyFill, releaseInFlight } from '../src/book';
import { orderHash } from '../src/order';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund, type Harness } from './harness';
import { V, signWithKey, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
let salt = 10_100n;
async function mk(key: string, over: Partial<OrderTuple>): Promise<VecOrder> {
  const order: OrderTuple = { salt: salt++, maker: V.keys[key].address.toLowerCase() as Hex, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...over };
  return { name: 'c', order, signature: await signWithKey(key, order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
}
type P = { taker: { hash: string }; makers: { hash: string }[]; makersPrice?: number };
const parties = (p: unknown) => [(p as P).taker.hash, ...(p as P).makers.map((m) => m.hash)];

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
  h.settleAccepts = true;
});

/// A (ask 40) in flight with X; B (bid 50) booked and searched while A was away; then C (ask 45) arrives, and while
/// C's pass awaits its refusal read, A's match reports (`back`).
async function scenario(back: (sql: SqlStorage, a: VecOrder, x: VecOrder) => void, aSize = 10_000_000n) {
  const a = await mk('eoaMaker1', { isBuy: false, price: 40, size: aSize });
  const x = await mk('eoaMaker3', { isBuy: true, price: 70 });
  const b = await mk('eoaTaker', { isBuy: true, price: 50 });
  const c = await mk('eoaMaker2', { isBuy: false, price: 45 });
  for (const o of [a, x, b, c]) fund(h.w, o.order, 10n ** 9n);
  expect((await h.place(a)).status).toBe(200);
  expect((await h.place(x)).status).toBe(200);
  expect(parties(h.settled[0]).sort(), 'A and X in flight').toEqual([a.hash, x.hash].sort());
  expect((await h.place(b)).status).toBe(200);
  expect(h.settled, 'B found nothing: A is in flight').toHaveLength(1);

  const inner = h.deps.refusalsSince;
  let fired = false;
  h.deps.refusalsSince = async (since) => {
    const r = await inner(since);
    if (!fired) {
      fired = true;
      back(h.state!.storage.sql, a, x);
    }
    return r;
  };
  const rc = await h.place(c);
  h.deps.refusalsSince = inner;
  expect(fired, "A's match reported during C's pass").toBe(true);
  return { a, b, c, rc };
}

describe("Codex R10 F1: an order back on the book during a pass's reads keeps its priority", () => {
  it('released: C does not take B at 50; the next pass has B take A at 40', async () => {
    const { a, b, rc } = await scenario((sql, a, x) => {
      sql.exec(`UPDATE orders SET remove_at_release = 1 WHERE hash = ?`, x.hash); // X cancelled while in flight
      releaseInFlight(sql, [a.hash, x.hash], h.w.nowMs);
    });
    expect(h.settled, 'C/B was not handed off ahead of B/A').toHaveLength(1);
    expect(rc.json).toMatchObject({ ok: true, booked: true, handedOff: 0, handoff: null });
    await h.tick();
    expect(h.settled).toHaveLength(2);
    expect(parties(h.settled[1]), 'B takes A').toEqual([b.hash, a.hash]);
  });

  it('part filled: A comes back with shares left; B takes them at 40 before C', async () => {
    const { a, b } = await scenario((sql, a, x) => {
      const fill = 10_000_000n;
      applyFill(sql, a.hash, fill, h.w.nowMs);
      applyFill(sql, x.hash, fill, h.w.nowMs);
      releaseInFlight(sql, [a.hash, x.hash], h.w.nowMs);
    }, 20_000_000n);
    expect(h.settled).toHaveLength(1);
    await h.tick();
    expect(h.settled).toHaveLength(2);
    expect(parties(h.settled[1])).toEqual([b.hash, a.hash]);
  });

  it('control: nothing comes back during the reads, so C takes B at once', async () => {
    const { b, c, rc } = await scenario(() => undefined);
    expect(h.settled).toHaveLength(2);
    expect(parties(h.settled[1])).toEqual([c.hash, b.hash]);
    expect(rc.json).toMatchObject({ handedOff: 1, handoff: 'accepted' });
  });
});

describe('R9 F2 as decided since R29: a pass may hand off another waiting booking; only its own is reported', () => {
  for (const answer of ['accepted', 'unknown'] as const) {
    it(`an older waiting bid is handed off in a newer request's pass (${answer}): that request reports none`, async () => {
      // B rests waiting (the settler was busy for its own hand-off); C's request then runs the pass that hands B off
      const s = await mk('eoaMaker1', { isBuy: false, price: 40 });
      const b = await mk('eoaTaker', { isBuy: true, price: 50 });
      const c = await mk('eoaMaker2', { isBuy: true, price: 10 }); // crosses nothing
      for (const o of [s, b, c]) fund(h.w, o.order, 10n ** 9n);
      expect((await h.place(s)).status).toBe(200);
      h.settleAccepts = false; // busy, no reason: both parties go back, still waiting
      const rb = await h.place(b);
      h.settleAccepts = true;
      expect(rb.json).toMatchObject({ ok: true, booked: true, handedOff: 1, handoff: 'refused' });
      h.settled.length = 0;
      if (answer === 'unknown') {
        const inner = h.deps.settle;
        h.deps.settle = async (x) => {
          await inner(x);
          throw new Error('lost');
        };
      }
      const rc = await h.place(c);
      expect(h.settled).toHaveLength(1);
      expect(parties(h.settled[0]), "B's hand-off, made in C's request").toEqual([b.hash, s.hash]);
      expect(rc.json).toMatchObject({ ok: true, booked: true, handedOff: 0, handoff: null });
      expect(await h.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM orders WHERE in_flight > 0`)).toEqual([{ n: 2 }]);
    });
  }
});
