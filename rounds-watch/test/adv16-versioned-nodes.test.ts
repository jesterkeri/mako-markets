// Adversary pass 16. A versioned fake chain behind a load balancer: every request goes to a node whose head lags by a
// random number of seconds, and it answers the STATE of the block it is asked about (a pinned block, or its own latest),
// not today's state (a lagging node answers an older block's state AND its older time). A pinned read sent to a node that
// has not reached that block is refused, as a real node does. Everything else is as adv8: Telegram refusing, runs lost, wallets
// crossing their thresholds, rounds settling late, never or as NoPrice, booked slots and skipped ones.
// Checks against the chain's TRUE history: no booked slot said, no slot said twice, every empty slot said once, no wallet
// said while it was not low, no round said unsettled that settled before 30 minutes, every long-unsettled round and every
// NoPrice said once, a refused Telegram send always reaches /fail, and no `ok` ping while a round has been unsettled for
// 50 minutes by the chain's own clock.
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, type Hex } from 'viem';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { STATUS, WATCH_ABI } from '../src/abi';
import { MAX_REQUESTS } from '../src/constants';
import { EXTRA_ABI } from '../src/extras';
import { AGGREGATE3_ABI, BLOCK_ABI, MULTICALL3 } from '../src/multicall';
import { makeNet } from '../src/net';
import { runWatch } from '../src/run';
import { houseOf } from '../../rounds-scheduler/src/plan';
import fixture from '../../keeper/test/fixtures/fixture-btcusd-1789529160.json';
import { cfg, deps, DS, freshWorld, INTERVAL, MON, RPC } from './world';

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Rd {
  create: number;
  start: number;
  /// when it stopped being Active (settled, or refunded), and how
  endAt: number;
  end: 'settled' | 'noprice' | 'never';
  twoSided: boolean;
}

interface Chain {
  rounds: Rd[];
  /// per wallet: [time, balance] changes, ascending
  bal: [number, bigint][][];
}

const word = (n: bigint | number) => encodeAbiParameters([{ type: 'uint256' }], [BigInt(n)]);

function stateAt(c: Chain, t: number) {
  const exist = c.rounds.map((r, i) => ({ r, id: i + 1 })).filter((x) => x.r.create <= t);
  const active = (r: Rd) => r.end === 'never' || r.endAt > t;
  return { count: exist.length, exist, active };
}

function answerInner(c: Chain, t: number, to: string, data: Hex): { success: boolean; returnData: Hex } {
  const ok = (h: Hex) => ({ success: true, returnData: h });
  const sel = data.slice(0, 10);
  try {
    const f = decodeFunctionData({ abi: BLOCK_ABI, data });
    void f;
    return ok(word(t));
  } catch {
    /* not a block view */
  }
  try {
    const { functionName, args } = decodeFunctionData({ abi: EXTRA_ABI, data });
    const st = stateAt(c, t);
    if (functionName === 'getEthBalance') {
      const i = cfg.wallets.findIndex((x) => x.address.toLowerCase() === String(args![0]).toLowerCase());
      let b = 1000n * MON;
      for (const [at, v] of c.bal[i]) if (at <= t) b = v;
      return ok(word(b));
    }
    if (functionName === 'creatorActiveRound') {
      const h = String(args![0]).toLowerCase() === cfg.houses[0].toLowerCase() ? 0 : 1;
      const x = st.exist.filter((e) => houseOf(e.r.start, INTERVAL) === h && st.active(e.r));
      return ok(word(x.length ? x[x.length - 1].id : 0));
    }
    if (functionName === 'activeRoundCount') return ok(word(st.exist.filter((e) => st.active(e.r)).length));
    return ok(word(10));
  } catch {
    /* not an extra read */
  }
  const st = stateAt(c, t);
  const { functionName, args } = decodeFunctionData({ abi: WATCH_ABI, data });
  void sel;
  void to;
  if (functionName === 'roundCount') return ok(word(st.count));
  if (functionName === 'DURATION') return ok(encodeAbiParameters([{ type: 'uint64' }], [900n]));
  const id = Number(args![0]);
  const e = st.exist.find((x) => x.id === id);
  const r = e?.r;
  const status = !r ? STATUS.None : st.active(r) ? STATUS.Active : r.end === 'settled' ? STATUS.Settled : STATUS.Refunded;
  const z = ('0x' + '0'.repeat(64)) as Hex;
  return ok(
    encodeFunctionResult({
      abi: WATCH_ABI,
      functionName: 'roundOf',
      result: {
        creator: '0x0000000000000000000000000000000000000C0C' as Hex,
        openTime: BigInt(r?.create ?? 0),
        startTime: BigInt(r?.start ?? 0),
        status,
        outcome: 0,
        refundReason: status === STATUS.Refunded ? 3 : 0,
        anchorPrice: 0n,
        closePrice: 0n,
        anchorObservedAt: 0,
        closeObservedAt: 0,
        anchorReportHash: z,
        closeReportHash: z,
        upPool: r ? MON : 0n,
        downPool: r && r.twoSided ? MON : 0n,
        upEntrants: 1,
        downEntrants: 1,
        protocolFee: 0n,
        creatorFee: 0n,
        distributable: 0n,
        winnersClaimed: 0,
        paidOut: 0n,
      },
    }),
  );
}

beforeAll(() => {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal);
});

describe('adversary 16: versioned chain, load-balanced lagging nodes', () => {
  for (let seed = 1; seed <= 30; seed++) {
    it(`seed ${seed}`, async () => {
      const r = rng(seed * 104729);
      const bad: string[] = [];
      const w = freshWorld();
      const T0 = 248_000 * INTERVAL;
      const T1 = T0 + 2 * 86_400;
      const TEND = T1 + 4 * 3600;
      w.meta.slotSince = T0;
      // a history the watch has already caught up with is not the point: start at T0 with no rounds
      const chain: Chain = { rounds: [], bal: cfg.wallets.map(() => []) };
      const slots = new Set<number>();
      for (let s = T0 + INTERVAL; s < TEND; s += INTERVAL) {
        const booked = r() < 0.8;
        if (!booked) continue;
        // booked from 15 min before the start down to the deadline's own second
        const create = s - 600 - (r() < 0.15 ? 0 : 200 + Math.floor(r() * 400));
        const twoSided = r() < 0.9;
        const k = r();
        let endAt = s + 900 + 30 + Math.floor(r() * 100);
        let end: Rd['end'] = 'settled';
        if (k < 0.1) endAt = s + 900 + 1800 + 2000 + Math.floor(r() * 10_000);
        else if (k < 0.2) {
          end = 'noprice';
          endAt = s + 900 + 900 + Math.floor(r() * 5000);
        } else if (k < 0.23) end = 'never';
        chain.rounds.push({ create, start: s, endAt, end, twoSided });
        slots.add(s);
      }
      // wallets: long and short low periods
      const lowSpans: [number, number][][] = cfg.wallets.map(() => []);
      cfg.wallets.forEach((wl, i) => {
        let t = T0 + Math.floor(r() * 7200);
        while (t < TEND) {
          const dur = r() < 0.3 ? 120 + Math.floor(r() * 900) : 1800 + Math.floor(r() * 36_000);
          chain.bal[i].push([t, wl.thresholdWei / 2n], [t + dur, wl.thresholdWei * 10n]);
          lowSpans[i].push([t, t + dur]);
          t += dur + 4500 + Math.floor(r() * 30_000);
        }
      });
      const lowAt = (i: number, t: number) => lowSpans[i].some(([a, b]) => t >= a && t < b);
      const everHigh = (i: number, a: number, b: number) => {
        for (let t = a; t <= b; t += 60) if (!lowAt(i, t)) return true;
        return false;
      };

      const delivered: { t: number; text: string }[] = [];
      const outageFrom = T0 + 3 * 3600 + Math.floor(r() * 20 * 3600);
      const outageTo = outageFrom + 3 * 3600 + Math.floor(r() * 10 * 3600);
      let okWhileUnsettled = '';
      const goodRuns: number[] = [];
      for (let t = T0; t < TEND; t += 300) {
        const healing = t >= T1;
        if (!healing && t >= outageFrom && t < outageTo) continue; // the watch itself is down
        if (!healing && r() < 0.04) continue;
        w.now = t * 1000;
        w.telegramOk = healing ? true : r() > 0.25;
        const lags = healing ? [0] : [0, 0, 0, 0, 20, 120, 400, 840];
        const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.startsWith(DS)) {
            return Response.json({ report: { feedID: fixture.feedID, validFromTimestamp: 1, observationsTimestamp: Number(new URL(url).searchParams.get('timestamp')), fullReport: fixture.fullReport } });
          }
          if (!url.startsWith(RPC)) throw new Error('unexpected url');
          const c = JSON.parse(String(init?.body)) as { id: number; params: [{ to: Hex; data: Hex }, string] };
          const lag = lags[Math.floor(r() * lags.length)];
          const head = t - lag;
          const blockParam = c.params[1];
          const at = blockParam === 'latest' ? head : parseInt(blockParam, 16);
          if (at > head) return Response.json({ jsonrpc: '2.0', id: c.id, error: { code: -32000, message: 'header not found' } });
          const { args } = decodeFunctionData({ abi: AGGREGATE3_ABI, data: c.params[0].data });
          const calls = args![0] as readonly { target: Hex; callData: Hex }[];
          const results = calls.map((x) => answerInner(chain, at, x.target, x.callData));
          return Response.json({ jsonrpc: '2.0', id: c.id, result: encodeFunctionResult({ abi: AGGREGATE3_ABI, functionName: 'aggregate3', result: results }) });
        }) as typeof fetch;
        void MULTICALL3;
        const d = deps(w);
        d.net = makeNet(fetchFn, () => w.now, async () => {}, w.now + 120_000, MAX_REQUESTS);
        const m0 = w.messages.length;
        const p0 = w.pings.length;
        const o = await runWatch(cfg, d);
        const msgs = w.messages.slice(m0);
        const pings = w.pings.slice(p0);
        const refused = msgs.length > 0 && !w.telegramOk;
        const failPing = pings.find((p) => p.kind === 'fail');
        if (o.status !== 'lease-lost') {
          if (refused && !failPing) bad.push(`t=${t - T0}: Telegram refused, no /fail (status ${o.status})`);
          if (!refused && failPing?.body.includes('TELEGRAM DELIVERY FAILED')) bad.push(`t=${t - T0}: false TELEGRAM DELIVERY FAILED claim`);
        }
        if (w.telegramOk && (o.status === 'quiet' || o.status === 'alerting')) goodRuns.push(t);
        if (w.telegramOk) for (const m of msgs) delivered.push({ t, text: m });
        // an ok ping while a round has been unsettled for 50 minutes by the chain's own clock
        if (pings.some((p) => p.kind === 'ok')) {
          const st = stateAt(chain, t);
          for (const e of st.exist) if (e.r.twoSided && st.active(e.r) && t - (e.r.start + 900) >= 3000) okWhileUnsettled ||= `t=${t - T0}: ok ping while round ${e.id} unsettled ${(t - e.r.start - 900) / 60} min`;
        }
      }
      if (okWhileUnsettled) bad.push(okWhileUnsettled);

      // what was said, from the delivered messages
      const seenSlot = new Map<number, number>();
      const seenUns = new Map<number, number>();
      const seenNp = new Map<number, number>();
      const walletSaid: { t: number }[][] = cfg.wallets.map(() => []);
      for (const { t, text } of delivered)
        for (const part of text.split('\n\n')) {
          const s = /Rounds slot (\S+) has NO round/.exec(part)?.[1];
          if (s) seenSlot.set(Date.parse(s) / 1000, (seenSlot.get(Date.parse(s) / 1000) ?? 0) + 1);
          const u = /^Round (\d+) is UNSETTLED/.exec(part)?.[1];
          if (u) seenUns.set(Number(u), (seenUns.get(Number(u)) ?? 0) + 1);
          const n = /^Round (\d+) REFUNDED NoPrice/.exec(part)?.[1];
          if (n) seenNp.set(Number(n), (seenNp.get(Number(n)) ?? 0) + 1);
          cfg.wallets.forEach((wl, i) => {
            if (part.startsWith(`Wallet ${wl.label} `)) walletSaid[i].push({ t });
          });
        }
      // slots
      for (const [s, n] of seenSlot) {
        if (n > 1) bad.push(`slot ${s - T0} said ${n} times`);
        if (slots.has(s)) bad.push(`slot ${s - T0} was booked and said missing`);
      }
      for (let s = T0 + INTERVAL; s - 600 < T1 - 3600; s += INTERVAL) if (!slots.has(s) && !seenSlot.has(s)) bad.push(`empty slot ${s - T0} never said`);
      // rounds
      chain.rounds.forEach((rd, i) => {
        const id = i + 1;
        const u = seenUns.get(id) ?? 0;
        const close = rd.start + 900;
        const unsettledFor = rd.end === 'never' ? Infinity : rd.endAt - close;
        if (u > 1) bad.push(`round ${id} said unsettled ${u} times`);
        if (u > 0 && (!rd.twoSided || unsettledFor <= 1800)) bad.push(`round ${id} said unsettled, but it ${rd.twoSided ? `ended ${unsettledFor} s after close` : 'is one-sided'}`);
        const goodInWindow = goodRuns.filter((x) => x >= close + 1800 + 1000 && x < Math.min(rd.end === 'never' ? Infinity : rd.endAt, TEND) - 600).length;
        if (rd.twoSided && unsettledFor > 1800 + 3000 && close + 1800 + 3000 < T1 && goodInWindow >= 3 && u === 0 &&!(rd.end === 'noprice' && (seenNp.get(id) ?? 0) > 0)) bad.push(`round ${id} unsettled ${unsettledFor} s, never said`);
        const np = seenNp.get(id) ?? 0;
        if (np > 1) bad.push(`round ${id} NoPrice said ${np} times`);
        if (np > 0 && rd.end !== 'noprice') bad.push(`round ${id} said NoPrice but ended ${rd.end}`);
        if (rd.end === 'noprice' && rd.endAt < T1 - 3600 && np === 0) bad.push(`round ${id} NoPrice never said`);
      });
      // wallets
      const everLow = (i: number, a: number, b: number) => {
        for (let t = a; t <= b; t += 30) if (lowAt(i, t)) return true;
        return false;
      };
      cfg.wallets.forEach((wl, i) => {
        const ts = walletSaid[i].map((x) => x.t);
        for (let k = 0; k < ts.length; k++) {
          if (!everLow(i, ts[k] - 900, ts[k])) bad.push(`${wl.label} said at ${ts[k] - T0} while it had not been low for 15 minutes`);
          if (k > 0 && ts[k] - ts[k - 1] < 6 * 3600 && !everHigh(i, ts[k - 1], ts[k])) bad.push(`${wl.label} repeated after ${(ts[k] - ts[k - 1]) / 3600} h without ever being high`);
        }
        for (const [a, b] of lowSpans[i]) {
          if (b - a < 7200 || b >= T1 - 3600) continue;
          const first = goodRuns.find((x) => x >= a + 1000 && x < b - 1000);
          if (first !== undefined && !ts.some((x) => x >= a && x <= first + 900)) bad.push(`${wl.label} low ${a - T0}..${b - T0}, a good run at ${first - T0}, never said`);
        }
      });
      expect(bad.slice(0, 8)).toEqual([]);
    }, 240_000);
  }
});
