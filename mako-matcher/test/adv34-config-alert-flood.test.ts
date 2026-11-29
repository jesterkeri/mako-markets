// Adversary R34 on 3fb68a4: every other settler hold (K unset, funder unset, no key, paused, wallet short, caps) alerts
// once per episode or per UTC day (settle.ts alertOnce / hold), so a held settler does not alert on every hand-off.
// The settler object's /settle handler answers an unusable configuration (no PRIMARY_RPC_URL, a bad exchange address)
// through its own alert call, with no such limit: every hand-off from every market writes another alert row and log line.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { MatcherSettler } from '../src/settler';
import { DIRECT } from './settle-helpers';

describe('adversary R34: an unusable settler configuration alerts once, not on every hand-off', () => {
  it('ten hand-offs while PRIMARY_RPC_URL is missing leave one alert, not ten', async () => {
    const stub = env.SETTLER.get(env.SETTLER.idFromName('adv34-flood'));
    const rows = await runInDurableObject(stub, async (_i, state) => {
      const inst = new MatcherSettler(state, { ...env, PRIMARY_RPC_URL: undefined } as Env);
      state.storage.sql.exec('DELETE FROM alerts');
      const body = JSON.stringify(DIRECT());
      for (let i = 0; i < 10; i++) {
        const res = await inst.fetch(new Request('https://settler/settle', { method: 'POST', body }));
        expect(res.status).toBe(503);
        await res.text();
      }
      return state.storage.sql.exec<{ code: string }>(`SELECT code FROM alerts WHERE code = 'held_no_primary_rpc'`).toArray();
    });
    expect(rows.length).toBeLessThanOrEqual(1);
  });
});
