// Adversary pass 6: the pass-5 simulation (a healthy scheduler at its */5 ticks, a keeper with outages, the watch on its cron
// minutes) with faults on the WATCH side as well: runs that never happen, a chain read that fails, a Telegram outage. The
// scheduler is healthy throughout, so every slot it leaves empty was left by one of its own rules; an alert must never say
// "does NOT match", must name the right rule when it says MATCHES, and every empty slot must be said once the watch can talk.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import { planSchedule } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL } from './world';

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function simulate(seed: number) {
  const r = rng(seed);
  const w = freshWorld();
  const T0 = 248_000 * INTERVAL;
  const days = 3;
  const T1 = T0 + days * 86_400;
  const windows = (n: number, minH: number, maxH: number): [number, number][] =>
    Array.from({ length: n }, () => {
      const a = T0 + Math.floor(r() * (days * 86_400 - 6 * 3600));
      return [a, a + Math.floor((minH + r() * (maxH - minH)) * 3600)] as [number, number];
    });
  const keeperDown = windows(3, 3, 12);
  const watchDown = windows(3, 0.2, 2);
  const tgDown = windows(2, 0.5, 5);
  const inW = (ws: [number, number][], t: number) => ws.some(([a, b]) => t >= a && t < b);
  const rounds: { start: number; house: 0 | 1; done: boolean; open: number }[] = [];
  const truth: Record<number, string> = {};
  let intent = false;
  const alerts: { slot: number; text: string; at: number }[] = [];
  const unfinished = (i: number) => !rounds[i].done;
  w.meta.slotSince = T0;
  for (let t = T0; t < T1; t += 60) {
    if (t % 300 === 0) {
      if (intent) intent = false;
      else {
        const hv = ([0, 1] as const).map((h) => {
          const id = rounds.findIndex((x, i) => x.house === h && unfinished(i));
          return { address: cfg.houses[h], activeRoundId: BigInt(id + 1), activeStart: id < 0 ? null : rounds[id].start };
        }) as unknown as Parameters<typeof planSchedule>[0]['houses'];
        const plan = planSchedule(
          {
            nowS: t,
            houses: hv,
            activeRoundCount: BigInt(rounds.filter((_, i) => unfinished(i)).length),
            maxActiveRounds: 10n,
            scheduledStarts: rounds.filter((_, i) => unfinished(i)).map((x) => x.start),
          },
          INTERVAL,
        );
        for (const s of plan.skips) truth[s.slot] = s.reason; // the latest planning tick that considered the slot
        const a = plan.actions[0];
        for (const act of plan.actions) if (act !== a) truth[act.startTime] = "one-per-run";
        if (a) {
          rounds.push({ start: a.startTime, house: a.house, done: false, open: t + 3 });
          intent = true;
        }
      }
    }
    if (!inW(keeperDown, t) && r() < 0.6) {
      const eligible = rounds.map((_, k) => k).filter((k) => unfinished(k) && t >= rounds[k].start + 960);
      const i = eligible.length === 0 ? -1 : eligible[0];
      if (i >= 0) rounds[i].done = true;
    }
    if (t % 300 === 60) {
      if (r() < 0.05) continue; // cron run lost
      w.now = t * 1000;
      w.rounds = rounds.map((x) => ({ start: x.start, open: x.open, status: x.done ? STATUS.Refunded : STATUS.Active, reason: x.done ? 1 : 0, up: 1n, down: 0n }));
      const act = ([0, 1] as const).map((h) => rounds.findIndex((x, i) => x.house === h && unfinished(i)) + 1);
      w.extras.houseActive = [BigInt(act[0]), BigInt(act[1])];
      w.extras.activeCount = BigInt(rounds.filter((_, i) => unfinished(i)).length);
      w.rpcDown = inW(watchDown, t);
      w.telegramOk = !inW(tgDown, t);
      const before = w.messages.length;
      await runWatch(cfg, deps(w));
      if (w.telegramOk)
        for (const m of w.messages.slice(before))
          for (const part of m.split('\n\n')) {
            const mm = /Rounds slot (\S+) has NO round/.exec(part);
            if (mm) alerts.push({ slot: Date.parse(mm[1]) / 1000, text: part, at: t });
          }
    }
  }
  return { alerts, truth, rounds, T0, T1 };
}

beforeAll(() => {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal);
});

describe('adversary 6: watch-side faults beside a healthy scheduler', () => {
  for (let seed = 1; seed <= 40; seed++) {
    it(`seed ${seed}: no false claim, every empty slot said once`, async () => {
      const bad: string[] = [];
      const { alerts, truth, rounds, T0, T1 } = await simulate(seed);
      const iso = (s: number) => new Date(s * 1000).toISOString();
      for (const a of alerts) {
        const tr = truth[a.slot];
        const claim = /MATCHES the scheduler's by-design (house-busy|cap) skip/.exec(a.text)?.[1];
        if (a.text.includes('does NOT match')) bad.push(`slot ${iso(a.slot)} said at ${iso(a.at)} NOT-match but truth=${tr}`);
        if (claim === 'house-busy' && !['house-busy', 'one-per-run'].includes(tr)) bad.push(`slot ${iso(a.slot)} said house-busy, truth=${tr}`);
        if (claim === 'cap' && tr !== 'cap-reached') bad.push(`slot ${iso(a.slot)} said cap, truth=${tr}`);
      }
      const per: Record<number, number> = {};
      for (const a of alerts) per[a.slot] = (per[a.slot] ?? 0) + 1;
      for (const [s, n] of Object.entries(per)) if (n > 1) bad.push(`slot ${iso(Number(s))} said ${n} times`);
      for (const a of alerts) if (rounds.some((x) => x.start === a.slot)) bad.push(`said booked slot ${iso(a.slot)}`);
      // silence: a slot with no round, whose deadline passed more than 12 h before the end, must have been said
      for (let s = T0 + 7200 * 2; s <= T1 - 12 * 3600; s += INTERVAL) {
        if (!rounds.some((x) => x.start === s) && !per[s]) bad.push(`slot ${iso(s)} had no round and was never said (truth=${truth[s]})`);
      }
      expect(bad.slice(0, 6)).toEqual([]);
    }, 120_000);
  }
});
