// Adversary advsig3. Adversary R35 (test/adv35-alert-eviction.test.ts): a market object keeps its alerts in a table bounded
// to the newest MAX_ALERT_ROWS, so a fault that writes a row per tick pushes older alerts (a market stop) out; the fix
// was `alertEpisode` (one row per code per UTC day) for every per-tick fault. `recheckSigners` (src/signers.ts) calls the
// raw `alert('signer_recheck_failed', ...)` for every account whose check errors, on every tick, up to
// SIGNER_ACCOUNTS_PER_TICK rows per tick. While the node refuses the exchange read, the record of a market stop is
// erased after MAX_ALERT_ROWS / SIGNER_ACCOUNTS_PER_TICK ticks (about 7 minutes at the 10 s tick).
// Plan 6.2 revert table: a stop "stops matching in that market and alerts"; people read the alerts table to restart it.
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_ALERT_ROWS } from '../src/config';
import { fresh, type Harness } from './harness';
import { regAccount } from './advsig3-support';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('advsig3: a failing signer re-check does not erase the record of a market stop', () => {
  // 200 ticks take about 23 s alone; the timeout covers a loaded machine (assertions unchanged)
  it('market_stopped is still in the alerts table after MAX_ALERT_ROWS ticks of a failing re-check', { timeout: 120_000 }, async () => {
    const a = await regAccount(h, 1);
    expect((await h.call('POST', '/outcome', { body: { id: `${'ee'.repeat(16)}-1`, stopMarket: 'an unrecognised revert (none)', release: [] } })).status).toBe(200);
    expect((await h.alerts()).some((r) => r.code === 'market_stopped')).toBe(true);

    // an OrderSignerSet for the account puts it in the queue; the exchange read then fails for as long as the node does
    h.w.block = 5010n;
    h.w.logSigner(a.order.maker, `0x${'0'.repeat(40)}`, 5005n);
    h.w.fail = (method, name) => (method === 'eth_call' && name === 'aggregate3' ? 'down' : null);
    for (let i = 0; i < MAX_ALERT_ROWS; i++) {
      h.w.nowMs += 10_000;
      await h.tick();
    }
    const alerts = await h.alerts();
    expect(alerts.some((r) => r.code === 'market_stopped'), 'the stop alert was evicted by signer_recheck_failed rows').toBe(true);
    expect(alerts.filter((r) => r.code === 'signer_recheck_failed').length, 'an episode, not a row per tick').toBeLessThan(5);
  });
});
