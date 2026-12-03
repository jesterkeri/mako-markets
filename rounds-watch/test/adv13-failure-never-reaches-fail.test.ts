// Adversary pass 13. A network blip takes out Telegram AND Healthchecks in the same run (both are outbound calls from the
// same Worker). The run pings /fail, Healthchecks does not accept it (the ping function returns false, as it does for a
// timeout, 429 or 5xx). The next run finds Telegram healthy, delivers the pending wallet alert, and pings `ok`.
// The Telegram failure never reached Healthchecks /fail, and nothing in the state remembers that it did not.
// Spec: "Healthchecks is the independent path: `/fail` whenever Telegram failed ...; every Telegram failure must reach
// `/fail`", under faults including "Telegram or Healthchecks down".
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, MON, KEEPER, type World } from './world';

let w: World;
const accepted: { kind: string; body: string }[] = [];

beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
  accepted.length = 0;
});

describe('adversary 13: a Telegram failure whose /fail ping was not accepted is still owed to Healthchecks', () => {
  it('pings /fail again until Healthchecks accepts it, even when the next run delivers fine', async () => {
    w.extras.balances[KEEPER.toLowerCase()] = MON; // keeper far below its threshold: a wallet line is due
    let hcUp = false;
    const d = () => ({
      ...deps(w),
      ping: async (kind: 'ok' | 'fail', body: string) => {
        w.pings.push({ kind, body });
        if (hcUp) accepted.push({ kind, body });
        return hcUp;
      },
    });

    // Run 1: Telegram and Healthchecks both fail.
    w.telegramOk = false;
    await runWatch(cfg, d());
    expect(w.pings.some((p) => p.kind === 'fail'), 'run 1 did try /fail').toBe(true);
    expect(accepted).toEqual([]);

    // Run 2: the network is back. The wallet alert is delivered.
    w.now += 300_000;
    w.telegramOk = true;
    hcUp = true;
    await runWatch(cfg, d());
    expect(w.messages.some((m) => m.includes('Wallet keeper'))).toBe(true);

    // Run 3: still healthy.
    w.now += 300_000;
    await runWatch(cfg, d());

    expect(
      accepted.some((p) => p.kind === 'fail'),
      'Healthchecks never accepted a /fail: the run-1 Telegram failure was lost',
    ).toBe(true);
  });
});
