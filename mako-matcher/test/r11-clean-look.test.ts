// Codex MATCHER R11 F2. A simulated drop for state a lagging node can show wrongly stands only on a second sighting
// of the same failure for the same order. A later successful simulation that included the order is contrary evidence:
// it ends the earlier sighting, so one more stale failure is a first sighting again, not a confirmation. Sightings of
// other orders are not touched.
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { STRAND_WAIT_MS } from '../src/settle';
import { DIRECT, drive, rows, withSettler } from './settle-helpers';
import { OP } from './settle-world';

const op = OP.address.toLowerCase() as Hex;
const dropped = (r: { outcomes: { body: { dropped?: { hash: Hex; reason: string }[] } }[] }) => r.outcomes.flatMap((o) => o.body.dropped ?? []);
const markers = (sql: SqlStorage) => rows<{ k: string }>(sql, `SELECT k FROM meta WHERE k LIKE 'sim\\_drop:%' ESCAPE '\\'`).map((x) => x.k);

describe('Codex R11 F2: a clean simulation clears an earlier failure sighting of its orders', () => {
  it('stale failure, clean simulation held for the wallet, one stale failure: the order stays', async () => {
    await withSettler(async (sql, r, mk) => {
      const p = DIRECT();
      const stale = { revert: { name: 'InsufficientCash', args: [p.taker.hash] } };
      let mode: 'stale' | 'clean' = 'stale';
      r.w.sim = () => (mode === 'stale' ? stale : {});
      const s = mk(sql);
      await drive(s, p, 1);
      expect(markers(sql)).toEqual([`sim_drop:${p.taker.hash}:InsufficientCash`]);
      // a clean simulation (the order was fundable), then the proposal is held for an unrelated reason
      mode = 'clean';
      r.w.balance = 0n;
      await drive(s, p, 1);
      expect(r.alerts.map((a) => a.code)).toContain('wallet_short');
      expect(r.w.sent).toHaveLength(0);
      expect(markers(sql)).toEqual([]);
      // one more stale failure is a first sighting
      mode = 'stale';
      r.w.balance = 10n ** 21n;
      await drive(s, p, 1);
      expect(dropped(r)).toEqual([]);
      expect(markers(sql)).toEqual([`sim_drop:${p.taker.hash}:InsufficientCash`]);
    });
  });

  it('the same for a cap hold instead of the wallet', async () => {
    await withSettler(async (sql, r, mk) => {
      const p = DIRECT();
      let stale = true;
      r.w.sim = () => (stale ? { revert: { name: 'InsufficientCash', args: [p.taker.hash] } } : {});
      const s = mk(sql);
      await drive(s, p, 1);
      stale = false;
      sql.exec(`UPDATE counters SET sends = 100`);
      await drive(s, p, 1);
      expect(r.alerts.map((a) => a.code)).toContain('cap_count');
      stale = true;
      await drive(s, p, 1);
      expect(dropped(r)).toEqual([]);
    });
  });

  it('control: two uninterrupted stale failures still drop the order', async () => {
    await withSettler(async (sql, r, mk) => {
      const p = DIRECT();
      r.w.sim = () => ({ revert: { name: 'InsufficientCash', args: [p.taker.hash] } });
      const s = mk(sql);
      await drive(s, p, 1);
      expect(dropped(r)).toEqual([]);
      await drive(s, p, 1);
      expect(dropped(r)).toEqual([{ hash: p.taker.hash, reason: 'insufficient_cash' }]);
    });
  });

  it("control: a clean simulation of order X does not clear order Y's marker", async () => {
    await withSettler(async (sql, r, mk) => {
      const p = DIRECT();
      const y = `0x${'ab'.repeat(32)}`;
      sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?)`, `sim_drop:${y}:InsufficientCash`, String(r.w.nowMs));
      sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?)`, `sim_drop:${p.taker.hash}:InsufficientCash`, String(r.w.nowMs));
      r.w.sim = () => ({});
      await drive(mk(sql), p, 1);
      expect(markers(sql)).toEqual([`sim_drop:${y}:InsufficientCash`]);
    });
  });

  it('a nonce seen passed, then unused, restarts the strand wait', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.onSend = () => ({ pending: true });
      const s = mk(sql);
      await drive(s, DIRECT(), 1);
      r.w.confirmedNonce.set(op, 1n); // a node ahead shows the nonce passed
      await s.run();
      expect(rows(sql, `SELECT k FROM meta WHERE k LIKE 'strand\\_seen:%' ESCAPE '\\'`)).toHaveLength(1);
      r.w.confirmedNonce.set(op, 0n); // the node answering now shows it unused
      await s.run();
      expect(rows(sql, `SELECT k FROM meta WHERE k LIKE 'strand\\_seen:%' ESCAPE '\\'`)).toHaveLength(0);
      r.w.nowMs += STRAND_WAIT_MS + 1000;
      r.w.confirmedNonce.set(op, 1n); // passed again: a first sighting, not a continuing one
      await s.run();
      expect(rows<{ n: number }>(sql, 'SELECT COUNT(*) AS n FROM in_flight')[0].n).toBe(1);
      expect(rows(sql, `SELECT status FROM send_log WHERE status = 'stranded'`)).toHaveLength(0);
    });
  });
});
