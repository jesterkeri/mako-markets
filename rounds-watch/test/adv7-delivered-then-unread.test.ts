// Adversary pass 7 on 04707f6. A low wallet whose Telegram line was DELIVERED, in a run where another wallet's balance could
// not be read, ends as 'rpc-error' (src/run.ts: `extrasUnread && status === 'quiet'`). runWatch then pings Healthchecks /fail
// "ROUND READ FAILED and TELEGRAM DELIVERY FAILED" for every line in outcome.extraLines, but watchOnce fills extraLines with
// the lines it TRIED, delivered ones included. The round read did not fail and Telegram did not fail.
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, HOUSE1, KEEPER, MON, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
  w.meta.slotSince = 4_000_000_000; // no slot is judged here
  w.rounds = [{ start: 1_789_000_000 - 3600, status: 1, up: 1n, down: 0n }]; // one-sided: no round condition
});

describe('adversary 7: a delivered alert is not a Telegram failure', () => {
  it('low keeper delivered on Telegram + house-1 balance unreadable: no Healthchecks /fail claiming Telegram failed', async () => {
    w.extras.balances[KEEPER.toLowerCase()] = MON; // below its 3 MON threshold
    w.extras.failBalance.add(HOUSE1.toLowerCase()); // this read fails inside the Multicall3 call
    const o = await runWatch(cfg, deps(w));
    expect(w.messages).toHaveLength(1); // the low keeper reached Telegram
    expect(Object.keys(w.meta.walletAlerted)).toEqual(['keeper']); // and is recorded as delivered
    expect(o.status).toBe('rpc-error');
    const lies = w.pings.filter((p) => p.kind === 'fail' && p.body.includes('TELEGRAM DELIVERY FAILED'));
    expect(lies).toEqual([]);
    // and a line Telegram delivered is not carried to Healthchecks at all (a low wallet is not a Healthchecks condition)
    expect(w.pings.filter((p) => p.kind === 'fail' && p.body.includes('Wallet keeper'))).toEqual([]);
  });

  it('missed slot delivered on Telegram + whole extras read down: same false /fail', async () => {
    w.meta.slotSince = 1_700_000_000; // slots judged
    w.rounds = [];
    w.extras.down = true;
    await runWatch(cfg, deps(w));
    expect(w.messages.some((m) => m.includes('has NO round'))).toBe(true); // delivered
    expect(w.pings.filter((p) => p.kind === 'fail' && p.body.includes('TELEGRAM DELIVERY FAILED'))).toEqual([]);
  });
});
