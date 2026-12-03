// Adversary pass 13 fix: a Telegram failure whose /fail was not accepted stays owed until one is, and then clears, so
// the watch goes back to `ok`. The real Durable Object clears it whether or not the page cursor moves, and never
// clears a newer failure than the one the accepted ping carried.
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, MON, KEEPER, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
});

describe('r5: the owed /fail', () => {
  it('is pinged until accepted, carries the failure time, then the watch pings ok again', async () => {
    w.extras.balances[KEEPER.toLowerCase()] = MON;
    let hcUp = false;
    const d = () => ({ ...deps(w), ping: async (kind: 'ok' | 'fail', body: string) => (w.pings.push({ kind, body }), hcUp) });
    w.telegramOk = false;
    await runWatch(cfg, d()); // Telegram and Healthchecks both fail
    expect(w.meta.failOwedAt).toBe(1_789_000_000_000);
    w.now += 300_000;
    w.telegramOk = true;
    await runWatch(cfg, d()); // Telegram back, Healthchecks still refusing: still owed
    expect(w.meta.failOwedAt).toBe(1_789_000_000_000);
    w.now += 300_000;
    hcUp = true;
    const before = w.pings.length;
    await runWatch(cfg, d());
    const p3 = w.pings.slice(before);
    expect(p3.map((p) => p.kind)).toEqual(['fail']);
    expect(p3[0].body).toContain('TELEGRAM DELIVERY FAILED at 2026-09-10T00:26:40Z');
    expect(w.meta.failOwedAt).toBeNull();
    w.now += 300_000;
    const before4 = w.pings.length;
    await runWatch(cfg, d());
    expect(w.pings.slice(before4).map((p) => p.kind)).toEqual(['ok']);
  });

  it('the Durable Object clears only the failure the ping carried, and whether or not the cursor moves', async () => {
    const s = env.WATCH_STATE.get(env.WATCH_STATE.idFromName('owed'));
    const a = await s.acquire(0);
    if (!a.ok) throw new Error('no lease');
    expect(await s.commit(a.token, { ...a.meta, hcCursor: 5, failOwedAt: 200 }, 1)).toEqual({ ok: true });
    expect(await s.advanceHcCursor(4, 9, 100)).toEqual({ ok: false }); // an older failure: the newer one stays
    let b = await s.acquire(2);
    if (!b.ok) throw new Error('no lease');
    expect(b.meta.failOwedAt).toBe(200);
    expect(await s.commit(b.token, b.meta, 3)).toEqual({ ok: true });
    expect(await s.advanceHcCursor(4, 9, 200)).toEqual({ ok: false }); // cursor elsewhere, owed still cleared
    b = await s.acquire(4);
    if (!b.ok) throw new Error('no lease');
    expect(b.meta.failOwedAt).toBeNull();
    expect(b.meta.hcCursor).toBe(5);
  });
});
