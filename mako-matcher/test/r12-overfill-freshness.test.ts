// Codex MATCHER R12 F1: after two Overfill sightings the settler read the order's fill at `latest`, separately from the
// revert. A node behind the book could answer an older, lower fill; the settler reported it (`reconcile`) and the market
// deleted the order whenever the reported fill was at or below its book, so a valid remainder was lost. Now the fill is
// read at a block where the Overfill itself is seen (the sent call's receipt block, or the head block the simulation is
// run again at, pinned), and the market deletes only on a fill EQUAL to its book (the match passed the book's own
// remainder: a matcher error); a lower fill proves nothing and the order stays; a higher one moves the book forward.
import { describe, expect, it } from 'vitest';
import { MULTICALL3 } from '../src/chain';
import type { Outcome } from '../src/outcome';
import { fresh, fund } from './harness';
import { DIRECT, drive, withSettler } from './settle-helpers';
import type { Rig } from './settle-world';
import { vec } from './vectors';

const M = DIRECT().makers[0].hash;
const overfill = { revert: { name: 'Overfill', args: [M] } };
const hex = (n: bigint) => `0x${n.toString(16)}`;

/// Records the block tag of every trace and multicall read.
function spy(r: Rig) {
  const calls: { m: string; block: unknown }[] = [];
  const orig = r.w.hooks!;
  r.w.hooks = async (m, p) => {
    if (m === 'debug_traceCall') calls.push({ m, block: p[1] });
    if (m === 'eth_call' && String((p[0] as { to: string }).to).toLowerCase() === MULTICALL3.toLowerCase()) calls.push({ m: 'multicall', block: p[1] });
    return orig(m, p);
  };
  return calls;
}
/// The simulation at a pinned block answers `pinned` instead of the usual result.
function pinnedSim(r: Rig, pinned: 'clean' | 'unavailable') {
  const orig = r.w.hooks!;
  r.w.hooks = async (m, p) => {
    if (m === 'debug_traceCall' && p[1] !== 'latest') {
      if (pinned === 'unavailable') return { error: { code: -32000, message: 'header not found' } };
      const save = r.w.sim;
      r.w.sim = () => ({});
      try {
        return await orig(m, p);
      } finally {
        r.w.sim = save;
      }
    }
    return orig(m, p);
  };
}
const twice = async (s: Parameters<typeof drive>[0]) => {
  await drive(s, DIRECT(), 1);
  await drive(s, DIRECT(), 1);
};

describe('the settler reads the fill where the Overfill is seen', () => {
  it('simulated: the simulation is run again pinned to the head block, and the fill is read at that same block', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.sim = () => overfill;
      r.w.orders.set(M, { filled: 30_000_000n, cancelled: false });
      const calls = spy(r);
      await twice(mk(sql));
      const head = hex(r.w.block);
      expect(calls.filter((c) => c.m === 'debug_traceCall' && c.block === head)).toHaveLength(1);
      const reads = calls.filter((c) => c.m === 'multicall' && c.block !== 'latest');
      expect(reads.map((c) => c.block)).toEqual([head]);
      expect(r.outcomes.at(-1)!.body.reconcile).toEqual([{ hash: M, filled: '30000000' }]);
    });
  });

  for (const pinned of ['clean', 'unavailable'] as const) {
    it(`simulated, the pinned simulation is ${pinned}: nothing is read, reconciled or dropped; the order goes back`, async () => {
      await withSettler(async (sql, r, mk) => {
        r.w.sim = () => overfill;
        r.w.orders.set(M, { filled: 30_000_000n, cancelled: false });
        pinnedSim(r, pinned);
        await twice(mk(sql));
        const o = r.outcomes.at(-1)!.body;
        expect(o.reconcile).toBeUndefined();
        expect(o.dropped ?? []).toEqual([]);
        expect(o.release).toContain(M);
        expect(r.alerts.map((a) => a.code)).toContain('overfill_unverified');
      });
    });
  }

  it('sent: the fill is read at the reverted transaction\'s own block, with no new simulation', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.orders.set(M, { filled: 30_000_000n, cancelled: false });
      r.w.onSend = () => ({ revert: { name: 'Overfill', args: [M] } });
      const calls = spy(r);
      await drive(mk(sql), DIRECT(), 1);
      const reads = calls.filter((c) => c.m === 'multicall' && c.block !== 'latest');
      expect(reads.map((c) => c.block)).toEqual([hex(r.w.block)]);
      expect(calls.filter((c) => c.m === 'debug_traceCall' && c.block !== 'latest')).toEqual([]);
      expect(r.outcomes.at(-1)!.body.reconcile).toEqual([{ hash: M, filled: '30000000' }]);
    });
  });
});

describe('settler to market: a lagging fill read never deletes a live remainder', () => {
  const ASK = vec('directMakerSell');
  const BID = vec('directTakerBuy');
  /// The settler's outcome for an Overfill whose fill read answers `chainRead`, simulated twice or sent once.
  async function settlerOutcome(chainRead: bigint, sent: boolean): Promise<Outcome> {
    return withSettler(async (sql, r, mk) => {
      r.w.orders.set(M, { filled: chainRead, cancelled: false });
      if (sent) {
        r.w.onSend = () => ({ revert: { name: 'Overfill', args: [M] } });
        await drive(mk(sql), DIRECT(), 1);
      } else {
        r.w.sim = () => overfill;
        await twice(mk(sql));
      }
      return r.outcomes.at(-1)!.body;
    });
  }
  /// A market whose book has the maker order at 30 shares filled.
  async function bookAt30() {
    const h = await fresh('1');
    fund(h.w, ASK.order, 500_000_000n);
    fund(h.w, BID.order, 500_000_000n);
    expect((await h.place(ASK)).status).toBe(200);
    expect((await h.place(BID)).status).toBe(200);
    expect(ASK.hash).toBe(M);
    expect((await h.call('POST', '/outcome', { body: { id: `${'cd'.repeat(16)}-1`, reconcile: [{ hash: M, filled: '30000000' }], release: [] } })).status).toBe(200);
    const fill = async () => (await h.sql<{ hash: string; filled: string }>('SELECT hash, filled FROM orders')).find((x) => x.hash === M)?.filled;
    expect(await fill()).toBe('30000000');
    return { h, fill };
  }

  for (const sent of [false, true]) {
    const how = sent ? 'mined revert' : 'two simulated sightings';
    it(`${how}: the chain is at 40 but the read answers 20 (behind the book's 30): the order stays at 30`, async () => {
      const o = await settlerOutcome(20_000_000n, sent);
      expect(o.reconcile).toEqual([{ hash: M, filled: '20000000' }]);
      const { h, fill } = await bookAt30();
      expect((await h.call('POST', '/outcome', { body: o })).status).toBe(200);
      expect(await fill()).toBe('30000000');
    });
    it(`${how}, control: a read equal to the book (a real matcher error) drops the order`, async () => {
      const o = await settlerOutcome(30_000_000n, sent);
      const { h, fill } = await bookAt30();
      expect((await h.call('POST', '/outcome', { body: o })).status).toBe(200);
      expect(await fill()).toBeUndefined();
    });
    it(`${how}, control: a read ahead of the book moves it forward and keeps the order`, async () => {
      const o = await settlerOutcome(40_000_000n, sent);
      const { h, fill } = await bookAt30();
      expect((await h.call('POST', '/outcome', { body: o })).status).toBe(200);
      expect(await fill()).toBe('40000000');
    });
  }
});
