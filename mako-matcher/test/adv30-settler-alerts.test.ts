// Adversary R30: MATCHER_SLICE2_BRIEF.md Phase B, "Alerts. Same table and log line as Phase A." The market object keeps
// its alerts in an `alerts` table; the settler's real storage has none, so makeAlert's INSERT throws and is swallowed
// and every settler alert (account_refused, stranded_transaction, not_operator, ...) survives only as a log line.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { makeAlert } from '../src/alerts';

describe('the settler keeps its alerts in a table, as the market object does', () => {
  it('an alert raised in the real MatcherSettler storage is readable afterwards', async () => {
    const stub = env.SETTLER.get(env.SETTLER.idFromName('adv30-alerts'));
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      makeAlert(sql, () => 1_000, () => undefined)('account_refused', 'adv30 probe');
      const tables = sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray().map((r) => r.name);
      expect(tables).toContain('alerts');
      expect(sql.exec<{ code: string }>(`SELECT code FROM alerts`).toArray().map((r) => r.code)).toContain('account_refused');
    });
  });
});
