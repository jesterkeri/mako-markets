// Adversary pass 16. Telegram refuses a low-wallet line (the only alert there is). The /fail body says
// "TELEGRAM DELIVERY FAILED: 0 of 0 alert lines in this ping; the rest rotate into the next pings." and then carries the wallet
// line anyway: the count covers round lines only, so the sentence is false about its own body (one alert line is in it, and
// nothing "rotates": wallet and slot lines are all repeated in every ping).
// Spec: goal "a ping body that lies"; "`/fail` whenever Telegram failed ..., the body carries the alert" (README Delivery).
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, KEEPER, MON, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
  w.meta.slotSince = 4_000_000_000; // no slot is judged here
});

describe('adversary 16: the /fail body must not miscount the alert lines it carries', () => {
  it('a refused wallet line does not go out as "0 of 0 alert lines"', async () => {
    w.extras.balances[KEEPER.toLowerCase()] = MON; // keeper threshold 3 MON
    w.telegramOk = false;
    await runWatch(cfg, deps(w));

    const fail = w.pings.find((p) => p.kind === 'fail');
    expect(fail, 'a /fail was pinged').toBeDefined();
    expect(fail!.body).toContain('Wallet keeper');
    expect(fail!.body, 'the body carries one alert line but says it carries none').not.toMatch(/: 0 of 0 alert lines/);
  });
});
