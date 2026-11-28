// Adversary R28 on cd6cf5d. R27 D1 closed the stale `filled` read for an order an outcome fills WHOLE (filled_orders).
// The same stale read is open for a PARTIAL fill: a booking cancelled off chain while in flight goes at release; its match
// fills part of it; a second intake of the same signed order that read the chain before that fill inserts it with the old
// `filled`. Nothing records a partial fill (plan 4.3: remaining is tracked per order hash; 6.2 step 3: the order's own state).
import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import type { Hex } from 'viem';
import { handleRequest } from '../src/market';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';

const ASK = vec('directMakerSell');

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

const rows = (hash: Hex) => h.sql<{ seq: number; filled: string; in_flight: number; size: string }>(`SELECT seq, filled, in_flight, size FROM orders WHERE hash = ?`, hash);

async function outcome(body: unknown) {
  const req = new Request('https://market/outcome', { method: 'POST', headers: { 'x-market-id': '1' }, body: JSON.stringify(body) });
  return handleRequest(h.state!, env, req, h.deps);
}

describe('adversary R28: a partial fill is not seen by an intake that read the chain earlier', () => {
  it('a booking cancelled in flight, part-filled by its match, is not booked again with the old fill', async () => {
    fund(h.w, ASK.order, 500_000_000n);
    expect((await h.place(ASK)).status).toBe(200);
    await h.sql(`UPDATE orders SET in_flight = ? WHERE hash = ?`, h.w.nowMs, ASK.hash);
    h.held = [ASK.hash];
    // the user cancels off chain: the booking is in a match, so it goes when that match reports
    const del = await h.call('DELETE', `/orders/${ASK.hash}`);
    expect((await del.json()) as Record<string, unknown>).toMatchObject({ atRelease: true });

    const size = BigInt(ASK.order.size);
    const part = size / 4n - ((size / 4n) % 10_000n);
    // the app sends the same signed order again; intake 2 has read the chain (filled 0) and now asks the settler
    const inner = h.deps.refusedToday;
    let ran = false;
    h.deps.refusedToday = async (m) => {
      const r = await inner(m);
      if (!ran) {
        ran = true;
        h.w.orders.set(ASK.hash, { filled: part, cancelled: false });
        await outcome({ id: `${'ab'.repeat(16)}-1`, applied: [{ hash: ASK.hash, fill: part.toString() }], release: [ASK.hash] });
      }
      return r;
    };
    const r = await h.place(ASK);
    expect(ran).toBe(true);
    const after = await rows(ASK.hash);
    const bad = after.filter((x) => BigInt(x.filled) !== part);
    expect(bad, `booked again with a stale fill (chain filled = ${part}); answer ${JSON.stringify(r.json)}`).toEqual([]);
  });
});
