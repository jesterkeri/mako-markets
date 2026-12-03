// Adversary pass 17. An earlier Telegram failure is still owed to /fail (meta.failOwedAt). This run reads the round
// state fine, but one wallet balance cannot be read (an inner Multicall3 read fails), so watchOnce turns a quiet run into
// status 'rpc-error' (src/run.ts: `if (extrasUnread && status === 'quiet') status = 'rpc-error'`). runWatch's rpc-error
// ping then says "ROUND READ FAILED" although the round read succeeded. Spec: "a ping body that lies" is a defect; the
// /fail itself is right (the Telegram failure is owed), only its body names the wrong failure.
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, KEEPER, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
  w.meta.slotSince = 4_000_000_000; // no slot is judged here
});

describe('adversary 17: the owed /fail body must not claim the round read failed when it did not', () => {
  it('control: round read ok, balance ok, owed failure -> /fail names the Telegram failure and no read failure', async () => {
    w.meta.failOwedAt = w.now - 3600_000;
    await runWatch(cfg, deps(w));
    const fails = w.pings.filter((p) => p.kind === 'fail');
    expect(fails.length).toBe(1);
    expect(fails[0].body).toContain('TELEGRAM DELIVERY FAILED');
    expect(fails[0].body).not.toContain('ROUND READ FAILED');
  });

  it('does not say ROUND READ FAILED when only one wallet balance was unreadable', async () => {
    w.meta.failOwedAt = w.now - 3600_000;
    w.extras.failBalance.add(KEEPER.toLowerCase());
    await runWatch(cfg, deps(w));
    const fails = w.pings.filter((p) => p.kind === 'fail');
    expect(fails.length, 'the owed /fail is still pinged').toBe(1);
    expect(fails[0].body, 'the round read succeeded, the body says it failed').not.toContain('ROUND READ FAILED');
  });
});
