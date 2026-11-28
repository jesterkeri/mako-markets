// Adversary R29 fix: waiting bookings take their turn in arrival order. A booking that comes back on the book (its
// match released, or part filled) makes every NEWER booking waiting again, because a newer one searched while it was in
// flight found nothing and now crosses it; and intake reports a hand-off only to a booking that is in it.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { OrderTuple } from '../src/abi';
import { orderHash } from '../src/order';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund, type Harness } from './harness';
import { V, signWithKey, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
let salt = 29_500n;

async function mk(key: string, over: Partial<OrderTuple>): Promise<VecOrder> {
  const order: OrderTuple = { salt: salt++, maker: V.keys[key].address.toLowerCase() as Hex, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...over };
  return { name: 'c', order, signature: await signWithKey(key, order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
}
type P = { taker: { hash: string }; makers: { hash: string }[] };
const parties = (p: unknown) => [(p as P).taker.hash, ...(p as P).makers.map((m) => m.hash)];
const outcome = (id: string, body: Record<string, unknown>) => h.call('POST', '/outcome', { body: { ...body, id: `${'29'.repeat(16)}-${id}` } });

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
  h.settleAccepts = true;
});

describe('a booking back on the book wakes every newer booking', () => {
  it('released: bid T searched while ask S was in flight found nothing; once S is back, T takes S, not the newer ask N', async () => {
    const s = await mk('eoaMaker1', { isBuy: false, price: 50 });
    const x = await mk('eoaMaker3', { isBuy: true, price: 70 });
    const t = await mk('eoaTaker', { isBuy: true, price: 60 });
    const n = await mk('eoaMaker2', { isBuy: false, price: 55 });
    for (const o of [s, x, t, n]) fund(h.w, o.order, 10n ** 9n);
    expect((await h.place(s)).status).toBe(200);
    expect((await h.place(x)).status).toBe(200);
    expect(parties(h.settled[0]).sort()).toEqual([s.hash, x.hash].sort()); // S and X in flight
    expect((await h.place(t)).status).toBe(200);
    expect(h.settled, 'S is in flight: T found nothing').toHaveLength(1);
    expect((await h.call('DELETE', `/orders/${x.hash}`)).status).toBe(200); // X cancelled: goes at release
    expect((await outcome('1', { release: [s.hash, x.hash] })).status).toBe(200); // the match did not happen
    const r = await h.place(n);
    expect(r.status).toBe(200);
    expect(h.settled).toHaveLength(2);
    expect(parties(h.settled[1]), 'T takes S at 50').toEqual([t.hash, s.hash]);
    // the hand-off is T's, not N's: N is booked and was in no hand-off
    expect([r.json.booked, r.json.handedOff, r.json.handoff]).toEqual([true, 0, null]);
  });

  it('part filled: S comes back with shares left; T, searched while S was in flight, takes them before the newer ask N', async () => {
    const s = await mk('eoaMaker1', { isBuy: false, price: 50, size: 20_000_000n });
    const x = await mk('eoaMaker3', { isBuy: true, price: 70 });
    const t = await mk('eoaTaker', { isBuy: true, price: 60 });
    const n = await mk('eoaMaker2', { isBuy: false, price: 55 });
    for (const o of [s, x, t, n]) fund(h.w, o.order, 10n ** 9n);
    expect((await h.place(s)).status).toBe(200);
    expect((await h.place(x)).status).toBe(200);
    expect((await h.place(t)).status).toBe(200);
    expect(h.settled).toHaveLength(1);
    const fill = String(x.order.size);
    expect((await outcome('2', { applied: [{ hash: s.hash, fill }, { hash: x.hash, fill }], release: [s.hash, x.hash] })).status).toBe(200);
    expect((await h.place(n)).status).toBe(200);
    expect(h.settled).toHaveLength(2);
    expect(parties(h.settled[1])).toEqual([t.hash, s.hash]);
  });
});

describe('intake reports a hand-off only to a booking in it', () => {
  it('a new order taken as a maker by an older waiting one gets that hand-off; one outside it gets none', async () => {
    const s = await mk('eoaMaker1', { isBuy: false, price: 50 });
    const t = await mk('eoaTaker', { isBuy: true, price: 40 }); // waits on the book, crosses nothing yet
    const n = await mk('eoaMaker2', { isBuy: false, price: 35 }); // newest: T may take it, and N is the taker anyway
    for (const o of [s, t, n]) fund(h.w, o.order, 10n ** 9n);
    expect((await h.place(s)).status).toBe(200);
    expect((await h.place(t)).status).toBe(200);
    expect(h.settled).toHaveLength(0);
    // searched and found nothing: neither waits any more, so later passes do not search them first again
    expect(await h.sql<{ waiting: number }>(`SELECT waiting FROM orders ORDER BY seq`)).toEqual([{ waiting: 0 }, { waiting: 0 }]);
    const r = await h.place(n);
    expect(h.settled).toHaveLength(1);
    expect(parties(h.settled[0])).toContain(n.hash);
    expect([r.json.handedOff, r.json.handoff]).toEqual([1, 'accepted']);
  });
});

describe('a pair the settler refuses for the proposal itself does not take every hand-off', () => {
  it('bad_proposal: the pair goes back without waiting, so the next tick hands over the next crossing pair', async () => {
    h.settleAccepts = false; // busy while all four arrive: both pairs wait
    const sA = await mk('eoaMaker1', { isBuy: false, price: 50, option: 0 });
    const bA = await mk('eoaTaker', { isBuy: true, price: 60, option: 0 });
    const sB = await mk('eoaMaker2', { isBuy: false, price: 40, option: 1 });
    const bB = await mk('eoaMaker3', { isBuy: true, price: 45, option: 1 });
    for (const o of [sA, bA, sB, bB]) {
      fund(h.w, o.order, 10n ** 9n);
      expect((await h.place(o)).status).toBe(200);
    }
    h.settled.length = 0;
    h.settleReason = 'bad_proposal'; // every proposal now refused as itself
    await h.tick();
    await h.tick();
    const takers = h.settled.map((p) => (p as P).taker.hash);
    expect(takers, 'pair A was refused as a proposal; pair B gets the next tick').toEqual([bA.hash, bB.hash]);
    expect(await h.sql<{ waiting: number }>(`SELECT waiting FROM orders WHERE hash = ?`, bA.hash)).toEqual([{ waiting: 0 }]);
  });

  it('busy (no proposal reason): the refused pair keeps its place and is offered first again', async () => {
    h.settleAccepts = false;
    const sA = await mk('eoaMaker1', { isBuy: false, price: 50, option: 0 });
    const bA = await mk('eoaTaker', { isBuy: true, price: 60, option: 0 });
    const sB = await mk('eoaMaker2', { isBuy: false, price: 40, option: 1 });
    const bB = await mk('eoaMaker3', { isBuy: true, price: 45, option: 1 });
    for (const o of [sA, bA, sB, bB]) {
      fund(h.w, o.order, 10n ** 9n);
      expect((await h.place(o)).status).toBe(200);
    }
    h.settled.length = 0;
    h.settleReason = 'busy';
    await h.tick();
    await h.tick();
    expect(h.settled.map((p) => (p as P).taker.hash)).toEqual([bA.hash, bA.hash]);
  });
});

describe('refusalReason reads the settler answer body', () => {
  it('the error of a refusal, bounded; nothing for an acceptance or a body that is not JSON', async () => {
    const { refusalReason } = await import('../src/market');
    expect(refusalReason('{"ok":false,"accepted":false,"error":"bad_proposal"}')).toBe('bad_proposal');
    expect(refusalReason(`{"error":"${'x'.repeat(100)}"}`)).toHaveLength(60);
    expect(refusalReason('{"ok":true,"accepted":true}')).toBeUndefined();
    expect(refusalReason('not json')).toBeUndefined();
  });
});
