// Adversary pass 14. Run 1: Telegram refuses a wallet alert and Healthchecks does not accept the /fail either (a network
// blip hits both), so the Telegram failure is owed to /fail (state.failOwedAt). Run 2: Healthchecks is reachable again but
// the RPC is down. runWatch returns early for 'rpc-error' and pings nothing, so the owed /fail is not sent while Healthchecks
// is up and the failure it carries stays unreported for as long as the RPC stays down.
// Spec: "Healthchecks is the independent path: `/fail` whenever Telegram failed ...; every Telegram failure must reach
// `/fail`", under faults including "Telegram or Healthchecks down" and "slow or failing RPC".
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, KEEPER, MON, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
});

describe('adversary 14: an owed /fail is not sent while the RPC is down', () => {
  it('pings /fail in a run whose RPC read fails while a Telegram failure is still owed', async () => {
    w.extras.balances[KEEPER.toLowerCase()] = MON; // a wallet line is due
    let hcUp = false;
    const accepted: { kind: string; body: string }[] = [];
    const d = () => ({
      ...deps(w),
      ping: async (kind: 'ok' | 'fail', body: string) => {
        w.pings.push({ kind, body });
        if (hcUp) accepted.push({ kind, body });
        return hcUp;
      },
    });

    // Run 1: Telegram down and Healthchecks down.
    w.telegramOk = false;
    await runWatch(cfg, d());
    expect(accepted).toEqual([]);
    expect(w.meta.failOwedAt, 'the failure is remembered as owed').not.toBeNull();

    // Run 2: Healthchecks is back, the RPC is down (every read answers 503).
    w.now += 300_000;
    hcUp = true;
    w.rpcDown = true;
    await runWatch(cfg, d());

    expect(
      accepted.some((p) => p.kind === 'fail'),
      'Healthchecks was reachable in run 2 but never got the owed /fail',
    ).toBe(true);
  });
});
