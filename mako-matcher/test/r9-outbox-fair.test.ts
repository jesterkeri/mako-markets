// Codex MATCHER R9 F1: the settler's outbox flush always started from the oldest row, so 50 or more markets whose
// reports keep failing filled every alarm's bounded budget, and a working market's outcome behind them was never sent
// (its marks stayed held and `submit` refused it as outcome_undelivered for good). Markets now take turns.
import { describe, expect, it } from 'vitest';
import { SUBREQUESTS } from '../src/settle';
import { rows, withSettler } from './settle-helpers';

const FAILING = 55; // more than one alarm's whole budget
const HEALTHY = '999';

describe('Codex R9 F1: failing markets cannot starve the outbox', () => {
  it('a working market behind 55 failing ones is reported within two alarms, in order, never past 50 subrequests', async () => {
    await withSettler(async (sql, r, mk) => {
      // two outcomes per failing market, then two for the working one, all older than nothing else
      for (let k = 0; k < FAILING; k++) for (let j = 0; j < 2; j++) sql.exec(`INSERT INTO outbox (market_id, body) VALUES (?, ?)`, String(100 + k), JSON.stringify({ release: [] }));
      for (let j = 0; j < 2; j++) sql.exec(`INSERT INTO outbox (market_id, body) VALUES (?, ?)`, HEALTHY, JSON.stringify({ release: [] }));
      const firstId = new Map(rows<{ market_id: string; id: number }>(sql, 'SELECT market_id, MIN(id) AS id FROM outbox GROUP BY market_id').map((x) => [x.market_id, x.id]));

      let used = 0;
      let most = 0;
      let down = true; // the failing markets' destinations
      const attempts: { market: string; id: string }[] = [];
      const delivered: { market: string; id: string }[] = [];
      r.over.verifyChain = async () => {
        used++;
      };
      r.over.report = async (m, b) => {
        used++;
        most = Math.max(most, used);
        if (used > SUBREQUESTS) throw new Error('Too many subrequests');
        attempts.push({ market: m, id: b.id });
        if (down && m !== HEALTHY) throw new Error('market unavailable');
        delivered.push({ market: m, id: b.id });
      };
      const s = mk(sql);
      const seq = (id: string) => Number(id.split('-')[1]);

      for (let t = 0; t < 2; t++) {
        used = 0;
        await s.run();
      }
      // the working market got both outcomes, oldest first
      expect(delivered.map((d) => d.market)).toEqual([HEALTHY, HEALTHY]);
      expect(seq(delivered[0].id)).toBeLessThan(seq(delivered[1].id));
      // a failing market was only ever tried with its oldest outcome: its later one never went ahead of it
      for (const a of attempts.filter((x) => x.market !== HEALTHY)) expect(seq(a.id), `market ${a.market}`).toBe(firstId.get(a.market));
      // nothing failing was lost
      expect(rows(sql, 'SELECT * FROM outbox').length).toBe(FAILING * 2);
      expect(most).toBeLessThanOrEqual(SUBREQUESTS);

      // every failing market keeps being tried: within a few more alarms each one has had a turn
      for (let t = 0; t < 3; t++) {
        used = 0;
        await s.run();
      }
      const tried = new Set(attempts.map((a) => a.market));
      for (let k = 0; k < FAILING; k++) expect(tried.has(String(100 + k)), `market ${100 + k} never tried`).toBe(true);

      // they recover: everything goes, each market's outcomes in id order, and no alarm passes the limit
      down = false;
      for (let t = 0; t < 6 && rows(sql, 'SELECT * FROM outbox').length > 0; t++) {
        used = 0;
        await s.run();
      }
      expect(rows(sql, 'SELECT * FROM outbox')).toEqual([]);
      const byMarket = new Map<string, number[]>();
      for (const d of delivered) byMarket.set(d.market, [...(byMarket.get(d.market) ?? []), seq(d.id)]);
      for (const [m, ids] of byMarket) expect(ids, `market ${m}`).toEqual([...ids].sort((a, b) => a - b));
      expect(most).toBeLessThanOrEqual(SUBREQUESTS);
    });
  });

  it('a market that fails in the first flush of an alarm goes behind the others in its second flush', async () => {
    await withSettler(async (sql, r, mk) => {
      for (const m of ['1', '2', '3']) sql.exec(`INSERT INTO outbox (market_id, body) VALUES (?, ?)`, m, JSON.stringify({ release: [] }));
      const order: string[] = [];
      r.over.verifyChain = async () => {};
      r.over.report = async (m) => {
        order.push(m);
        if (m === '1') throw new Error('market unavailable');
      };
      await mk(sql).run();
      // first flush (budget 2): 1 fails, 2 goes; second flush: 3 first, then 1 again last
      expect(order).toEqual(['1', '2', '3', '1']);
      expect(rows<{ market_id: string }>(sql, 'SELECT market_id FROM outbox').map((x) => x.market_id)).toEqual(['1']);
    });
  });
});
