// Adversary R31: plan 6.3 "If the wallet cannot pay a send's worst charge ..., the settler sends nothing, holds every market
// and alerts; ... resumes after the next top-up." The settler alerts once per reason per UTC day (settle.ts alertOnce), so
// a wallet that is short, topped up, and short AGAIN the same day holds every market the second time with no alert:
// the owner is told about the first episode and never about the second.
import { describe, expect, it } from 'vitest';
import { DIRECT, drive, withSettler } from './settle-helpers';

describe('adversary R31: every wallet-short episode alerts, not only the first of the UTC day', () => {
  it('short, topped up and settling, short again: two alerts', async () => {
    await withSettler(async (sql, r, mk) => {
      const s = mk(sql);
      const count = () => r.alerts.filter((a) => a.code === 'wallet_short').length;
      r.w.balance = 1n;
      await drive(s, DIRECT());
      expect(r.w.sent).toHaveLength(0);
      expect(count()).toBe(1);
      r.w.balance = 10n ** 21n; // the owner tops up
      await drive(s, DIRECT());
      expect(r.w.sent).toHaveLength(1); // it resumed
      r.w.balance = 1n; // short again, the same UTC day
      await drive(s, DIRECT());
      expect(r.w.sent).toHaveLength(1); // held again
      expect(count()).toBe(2);
    });
  });
});
