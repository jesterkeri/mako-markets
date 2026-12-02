// Adversary pass 5: random walks over wallet balance, Telegram and chain reads, checking the owner's rules for a low wallet:
// Telegram only, at most every 6 h while low, a top-up ends it, and /fail is reached only when Telegram refused something.
// One test per seed: workerd allows 10,000 active AbortSignal.timeout timers per test and every request leaves one, so a long
// walk in one test would turn every later run into a "network" failure that has nothing to do with the Worker.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { runWatch } from '../src/run';
import { BALANCE_REPEAT_MS } from '../src/extras';
import { cfg, deps, freshWorld, KEEPER, MON, type World } from './world';

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// workerd allows 10,000 active timers; send() makes one per request. A signal that never fires keeps a long run honest.
beforeAll(() => {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal);
});

describe('adversary 5: low wallet random walk', () => {
  for (let seed = 1; seed <= 40; seed++) {
    it(`seed ${seed}: keeps the owner rules`, async () => {
      const bad: string[] = [];
      const r = rng(seed);
      const w: World = freshWorld();
      w.meta.slotSince = 4_000_000_000; // no slot is judged here
      const T0 = 1_789_000_000;
      let lastSaid = -Infinity;
      // a top-up held 15 minutes (every readable run at or above the threshold) since the last said; owner 2026-12-02
      // (was: any one read at or above it)
      let clearedSince = true;
      let highSince: number | null = null;
      let lowNow = false;
      for (let k = 0; k < 500; k++) {
        const t = T0 + k * 300;
        w.now = t * 1000;
        if (r() < 0.04) lowNow = !lowNow;
        w.extras.balances[KEEPER.toLowerCase()] = lowNow ? MON : 100n * MON;
        w.telegramOk = r() > 0.25;
        w.extras.down = r() < 0.05;
        w.extras.failBalance = new Set(r() < 0.05 ? [KEEPER.toLowerCase()] : []);
        w.rpcDown = r() < 0.03;
        const pings = w.pings.length;
        const msgs = w.messages.length;
        const before = JSON.stringify(w.meta.walletAlerted);
        const o = await runWatch(cfg, deps(w));
        const readOk = !w.rpcDown && !w.extras.down && !w.extras.failBalance.has(KEEPER.toLowerCase());
        const said = w.meta.walletAlerted.keeper === t * 1000 && before !== JSON.stringify(w.meta.walletAlerted);
        if (readOk && !lowNow) {
          highSince ??= t;
          if (t - highSince >= 900) clearedSince = true;
        }
        if (readOk && lowNow) highSince = null;
        if (said) {
          if (!clearedSince && t * 1000 - lastSaid < BALANCE_REPEAT_MS) bad.push(`k ${k}: said again after ${(t * 1000 - lastSaid) / 3600_000} h`);
          lastSaid = t * 1000;
          clearedSince = false;
        }
        const newPings = w.pings.slice(pings);
        const newMsgs = w.messages.slice(msgs);
        const tgRefused = newMsgs.length > 0 && !w.telegramOk;
        if (newPings.some((p) => p.kind === 'fail') && !tgRefused) bad.push(`k ${k}: /fail without a refused Telegram send (status ${o.status})`);
        if (tgRefused && o.status !== 'lease-lost' && !newPings.some((p) => p.kind === 'fail')) bad.push(`k ${k}: Telegram refused but no /fail (status ${o.status})`);
        if (readOk && lowNow && w.telegramOk && (clearedSince || t * 1000 - lastSaid >= BALANCE_REPEAT_MS) && !said) bad.push(`k ${k}: low readable wallet not said`);
        if (readOk && !lowNow && newMsgs.some((m) => m.includes('Wallet keeper'))) bad.push(`k ${k}: said a healthy wallet`);
        if (readOk && o.status === 'rpc-error') bad.push(`k ${k}: readable run reported rpc-error`);
      }
      expect(bad.slice(0, 8)).toEqual([]);
    }, 120_000);
  }
});
