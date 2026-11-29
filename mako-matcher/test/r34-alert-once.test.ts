// R34 follow-up pins: the InsufficientGas streak alerts once per streak, and the once-a-day alert marks of earlier
// days are dropped, so they never pile up.
import { describe, expect, it } from 'vitest';
import { alertOncePerDay } from '../src/settle';
import { DIRECT, drive, withSettler } from './settle-helpers';

describe('R34: alerts that would repeat are sent once', () => {
  it('six InsufficientGas simulations in a row alert once', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.sim = () => ({ revert: { name: 'InsufficientGas' } });
      const s = mk(sql);
      for (let i = 0; i < 6; i++) await drive(s, DIRECT());
      expect(r.alerts.filter((a) => a.code === 'insufficient_gas_streak')).toHaveLength(1);
    });
  });

  it('once a day per reason; a new day alerts again and drops the old day\'s marks', async () => {
    await withSettler(async (sql) => {
      const day1 = Date.UTC(2033, 4, 17, 12);
      let n = 0;
      for (let i = 0; i < 3; i++) alertOncePerDay(sql, day1, 'held_no_primary_rpc', () => n++);
      alertOncePerDay(sql, day1, 'not_configured', () => n++);
      expect(n).toBe(2);
      alertOncePerDay(sql, day1 + 86_400_000, 'held_no_primary_rpc', () => n++);
      expect(n).toBe(3);
      const marks = sql.exec<{ k: string }>(`SELECT k FROM meta WHERE k LIKE 'alerted:%'`).toArray().map((x) => x.k);
      expect(marks).toEqual(['alerted:held_no_primary_rpc:2033-05-18']);
    });
  });
});
