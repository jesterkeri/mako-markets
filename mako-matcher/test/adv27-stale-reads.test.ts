// Adversary R27 on 91f32dd. Two decisions made from a state read BEFORE an await and acted on AFTER it, in the one
// synchronous block that commits them. R20 to R22 closed this class for a hash freed by a cancel, expiry or nonce bump.
// Two members of the class are still open:
//   1. Intake reads the order's chain state (`filled`) at `readIntake`, then awaits the settler's refusal list, then
//      inserts with that stale `filled`. If the order's own match settles and its outcome fully fills (and so deletes)
//      the booking in that gap, the duplicate check finds nothing and the fully filled order is booked again as new
//      (plan 4.3 duplicate settlement, 6.2 step 3 "order's own state"). No log of fills is read, so nothing removes it.
//   2. A matching pass checks `stopped` once at its start, then awaits the chain and the refusal list before it hands
//      off. A stop outcome applied in that gap does not stop the hand-off (plan 6.2: "stops matching in that market").
import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import type { Hex } from 'viem';
import { handleRequest } from '../src/market';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';

const ASK = vec('directMakerSell');
const BID = vec('directTakerBuy');

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

const rows = (hash: Hex) => h.sql<{ seq: number; filled: string; in_flight: number }>(`SELECT seq, filled, in_flight FROM orders WHERE hash = ?`, hash);

/// The settler's POST /outcome, delivered from inside the object while one of its requests awaits.
async function outcome(body: unknown) {
  const req = new Request('https://market/outcome', { method: 'POST', headers: { 'x-market-id': '1' }, body: JSON.stringify(body) });
  return handleRequest(h.state!, env, req, h.deps);
}

describe('adversary R27: state read before an await, acted on after it', () => {
  it('an order fully filled by its own match while a second intake of it awaits is not booked again', async () => {
    fund(h.w, ASK.order, 500_000_000n);
    expect((await h.place(ASK)).status).toBe(200);
    await h.sql(`UPDATE orders SET in_flight = ? WHERE hash = ?`, h.w.nowMs, ASK.hash); // its match is with the settler
    h.held = [ASK.hash];

    // a client retry of the same signed order: intake 2 has read the chain (filled 0) and now asks the settler
    const inner = h.deps.refusedToday;
    let ran = false;
    h.deps.refusedToday = async (m) => {
      const r = await inner(m);
      if (!ran) {
        ran = true;
        // the match mines and the settler reports: the whole order is filled
        h.w.orders.set(ASK.hash, { filled: ASK.order.size, cancelled: false });
        await outcome({ id: `${'ab'.repeat(16)}-1`, applied: [{ hash: ASK.hash, fill: ASK.order.size.toString() }], release: [ASK.hash] });
      }
      return r;
    };
    const r = await h.place(ASK);
    expect(ran).toBe(true);
    const after = await rows(ASK.hash);
    expect(after, `a fully filled order (chain filled = size) is booked again as new; answer ${JSON.stringify(r.json)}`).toEqual([]);
  });

  it('a stop outcome applied while a pass awaits its chain reads stops the hand-off', async () => {
    fund(h.w, ASK.order, 500_000_000n);
    fund(h.w, BID.order, 500_000_000n);
    expect((await h.place(ASK)).status).toBe(200);
    expect(h.settled).toHaveLength(0);

    // BID crosses ASK: its pass reads the refusal list before it hands off; the stop lands in that read
    const inner = h.deps.refusalsSince;
    let ran = false;
    h.deps.refusalsSince = async (s) => {
      const r = await inner(s);
      if (!ran) {
        ran = true;
        await outcome({ id: `${'cd'.repeat(16)}-1`, stopMarket: 'an unrecognised revert (none)', release: [] });
      }
      return r;
    };
    await h.place(BID);
    expect(ran).toBe(true);
    const stopped = await h.sql<{ v: string }>(`SELECT v FROM meta WHERE k = 'stopped'`);
    expect(stopped, 'the market is stopped').toHaveLength(1);
    expect(h.settled, 'a proposal was handed to the settler after the market was stopped').toHaveLength(0);
  });
});
