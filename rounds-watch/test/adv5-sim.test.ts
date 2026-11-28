// Adversary pass 5: a whole-system simulation. A healthy scheduler (rounds-scheduler/src/plan.ts planSchedule, one booking per
// run, then one run that only clears the send intent, exactly as rounds-scheduler/src/index.ts does at its */5 ticks) and a keeper
// (one finish per minute) run beside the watch (cron minutes 1,6,11,... as wrangler.toml). The keeper has random outages.
// The scheduler is healthy throughout, so every slot it leaves empty was left by one of its own rules, and an alert must never
// say "does NOT match".
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import { planSchedule } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL, type World } from './world';

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Sim {
  rounds: { start: number; house: 0 | 1; done: boolean }[];
  reasonAtLastChance: Record<number, string>;
}

async function simulate(seed: number): Promise<{ alerts: { slot: number; text: string; at: number }[]; sim: Sim; w: World }> {
  const r = rng(seed);
  const w = freshWorld();
  const T0 = 248_000 * INTERVAL;
  const days = 3;
  const T1 = T0 + days * 86_400;
  const outages: [number, number][] = [];
  for (let i = 0; i < 3; i++) {
    const a = T0 + Math.floor(r() * (days * 86_400 - 6 * 3600));
    outages.push([a, a + Math.floor((3 + r() * 9) * 3600)]);
  }
  const sim: Sim = { rounds: [], reasonAtLastChance: {} };
  let intent = false;
  const alerts: { slot: number; text: string; at: number }[] = [];
  const unfinished = (i: number) => !sim.rounds[i].done;
  for (let t = T0; t < T1; t += 60) {
    // scheduler tick: reads state before this minute's keeper transaction lands
    if (t % 300 === 0) {
      if (intent) intent = false;
      else {
        const hv = ([0, 1] as const).map((h) => {
          const id = sim.rounds.findIndex((x, i) => x.house === h && unfinished(i));
          return { address: cfg.houses[h], activeRoundId: BigInt(id + 1), activeStart: id < 0 ? null : sim.rounds[id].start };
        }) as unknown as Parameters<typeof planSchedule>[0]['houses'];
        const view = {
          nowS: t,
          houses: hv,
          activeRoundCount: BigInt(sim.rounds.filter((_, i) => unfinished(i)).length),
          maxActiveRounds: 10n,
          scheduledStarts: sim.rounds.filter((_, i) => unfinished(i)).map((x) => x.start),
        };
        const plan = planSchedule(view, INTERVAL);
        for (const s of plan.skips) if (s.slot - 900 === t) sim.reasonAtLastChance[s.slot] = s.reason;
        const a = plan.actions[0];
        for (const act of plan.actions) if (act.startTime - 900 === t && act !== a) sim.reasonAtLastChance[act.startTime] = 'one-per-run';
        if (a) {
          sim.rounds.push({ start: a.startTime, house: a.house, done: false });
          intent = true;
        }
      }
    }
    // keeper: one finish per minute, in id order, once a round is 960 s past its start (900 s + one minute), unless down
    if (!outages.some(([a, b]) => t >= a && t < b) && r() < 0.6) {
      const eligible = sim.rounds.map((x, k) => k).filter((k) => unfinished(k) && t >= sim.rounds[k].start + 960);
      // even seeds: first in, first out. odd seeds: the keeper's attempts-first rule can put a wedged older round last, so any order.
      const i = eligible.length === 0 ? -1 : seed % 2 === 0 ? eligible[0] : eligible[Math.floor(r() * eligible.length)];
      if (i >= 0) sim.rounds[i].done = true;
    }
    // watch: cron minutes 1,6,11,...
    if (t % 300 === 60) {
      w.now = t * 1000;
      w.rounds = sim.rounds.map((x) => ({ start: x.start, status: x.done ? STATUS.Refunded : STATUS.Active, reason: x.done ? 1 : 0, up: 1n, down: 0n }));
      const act = ([0, 1] as const).map((h) => sim.rounds.findIndex((x, i) => x.house === h && unfinished(i)) + 1);
      w.extras.houseActive = [BigInt(act[0]), BigInt(act[1])];
      w.extras.activeCount = BigInt(sim.rounds.filter((_, i) => unfinished(i)).length);
      const before = w.messages.length;
      await runWatch(cfg, deps(w));
      for (const m of w.messages.slice(before)) {
        for (const part of m.split('\n\n')) {
          const mm = /Rounds slot (\S+) has NO round/.exec(part);
          if (mm) alerts.push({ slot: Date.parse(mm[1]) / 1000, text: part, at: t });
        }
      }
    }
  }
  return { alerts, sim, w };
}

// workerd allows 10,000 active timers; send() makes one per request. A signal that never fires keeps a long run honest.
beforeAll(() => {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal);
});

describe('adversary 5: a healthy scheduler and a keeper with outages', () => {
  for (let seed = 1; seed <= 30; seed++) {
    it(`seed ${seed}: never says a skip does NOT match the scheduler, says each empty slot once, never a booked slot`, async () => {
      const bad: string[] = [];
      const { alerts, sim } = await simulate(seed);
      for (const a of alerts) {
        if (a.text.includes('does NOT match'))
          bad.push(`seed ${seed} slot ${new Date(a.slot * 1000).toISOString()} truth=${sim.reasonAtLastChance[a.slot]} :: ${a.text.slice(a.text.indexOf('It belonged'))}`);
      }
      const per: Record<number, number> = {};
      for (const a of alerts) per[a.slot] = (per[a.slot] ?? 0) + 1;
      for (const [s, n] of Object.entries(per)) if (n > 1) bad.push(`seed ${seed} slot ${s} said ${n} times`);
      for (const a of alerts) if (sim.rounds.some((x) => x.start === a.slot)) bad.push(`seed ${seed} said booked slot ${a.slot}`);
      expect(bad).toEqual([]);
    }, 120_000);
  }
});

describe('adversary 5: the simulation is not vacuous', () => {
  it('the outages produce missed slots to judge', async () => {
    const stats: Record<string, number> = {};
    for (let seed = 1; seed <= 12; seed++) {
      const { alerts, sim } = await simulate(seed);
      for (const a of alerts) {
        const k = (/MATCHES the scheduler's by-design (\S+)/.exec(a.text)?.[1] ?? (a.text.includes('cannot say') ? 'cannot' : 'other')) + '/' + sim.reasonAtLastChance[a.slot];
        stats[k] = (stats[k] ?? 0) + 1;
      }
    }
    const total = Object.values(stats).reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(30); // the keeper outages really do leave slots empty, so the checks above are not vacuous
  }, 120_000);
});
