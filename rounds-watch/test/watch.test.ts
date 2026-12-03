// The liveness watch against a fake chain and a fake Data Streams API (N21). Nothing leaves the machine.
//
// What must hold: every two-sided round unsettled 30 minutes after close is flagged, and every NoPrice
// refund, once each, with whether reports existed for both seconds; an honest round is never flagged; an
// alert Telegram did not confirm is retried and also reaches Healthchecks; no secret reaches any output.

import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, type Hex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { REFUND_REASON, STATUS, WATCH_ABI } from '../src/abi';
import { makeNet } from '../src/net';
import { multicallAnswer } from './multicall-fake';
import { answerExtra, freshExtras, isExtra, type ExtraWorld } from './extras-fake';
import { answerBlock } from './block-fake';
import { cfg as worldCfg, HOUSE1, HOUSE2 } from './world';
import { healthchecksAccepted, runWatch, UNSETTLED_ALERT_S, type WatchConfig, type WatchDeps } from '../src/run';
import { INITIAL_META, type Meta } from '../src/state';
import fixture from '../../keeper/test/fixtures/fixture-btcusd-1789529160.json';

const RPC = 'https://rpc.test';
const DS = 'https://ds.test';
const SECRET = 'S3CRET-never-print';
const cfg: WatchConfig = {
  ...worldCfg,
  roundsAddress: '0x00000000000000000000000000000000000A11CE',
  rpcUrl: RPC,
  datastreamsUrl: DS,
  datastreamsKey: 'APIKEY-never-print',
  datastreamsSecret: SECRET,
};
const C = 1_789_530_060;

interface R {
  start: number;
  status: number;
  reason?: number;
  up: bigint;
  down: bigint;
}

let w: {
  now: number;
  rounds: R[];
  missing: Set<number>;
  telegramOk: boolean;
  messages: string[];
  pings: { kind: string; body: string }[];
  meta: Meta;
  rpcDown: boolean;
  dsRequests: number;
  rpcItems: number;
  failReads: Set<number>;
  extras: ExtraWorld;
  /// Healthchecks accepts each ping unless this says otherwise (shifted per ping).
  hcAccept: boolean[];
};

function roundResult(r: R) {
  return {
    creator: '0x0000000000000000000000000000000000000C0C' as Hex,
    openTime: BigInt(r.start - 3600),
    startTime: BigInt(r.start),
    status: r.status,
    outcome: 0,
    refundReason: r.reason ?? 0,
    anchorPrice: 0n,
    closePrice: 0n,
    anchorObservedAt: 0,
    closeObservedAt: 0,
    anchorReportHash: ('0x' + '0'.repeat(64)) as Hex,
    closeReportHash: ('0x' + '0'.repeat(64)) as Hex,
    upPool: r.up,
    downPool: r.down,
    upEntrants: 1,
    downEntrants: 1,
    protocolFee: 0n,
    creatorFee: 0n,
    distributable: 0n,
    winnersClaimed: 0,
    paidOut: 0n,
  };
}

const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.startsWith(RPC)) {
    if (w.rpcDown) return new Response('down', { status: 503 });
    const c = JSON.parse(String(init?.body)) as { id: number; params: [{ to: Hex; data: Hex }] };
    // as the public Monad RPC answers since 2026-11-03: single calls only, any array body is refused
    if (Array.isArray(c)) return new Response('Restricted JSON RPC method', { status: 403 });
    w.rpcItems += 1;
    // Multicall3: answer each inner read with the same fake, as the real contract would.
    const mc = multicallAnswer(c.params[0], (inner) => readItem(inner.data));
    if (mc) return Response.json({ jsonrpc: '2.0', id: c.id, ...(mc as object) });
    return Response.json({ jsonrpc: '2.0', id: c.id, result: answerRead(c.params[0].data) });
  }
  if (url.startsWith(DS)) {
    w.dsRequests++;
    const b = Number(new URL(url).searchParams.get('timestamp'));
    if (w.missing.has(b)) return new Response('not found', { status: 404 });
    return Response.json({ report: { feedID: fixture.feedID, validFromTimestamp: b, observationsTimestamp: b, fullReport: fixture.fullReport } });
  }
  throw new Error('unexpected url');
}) as typeof fetch;

function readItem(data: Hex): unknown {
  if (isExtra(data)) {
    const a = answerExtra(w.extras, data);
    return a.ok ? { result: a.result } : { error: { code: 3, message: 'execution reverted' } };
  }
  const b = answerBlock(data, Math.floor(w.now / 1000));
  if (b) return { result: b };
  const { functionName, args } = decodeFunctionData({ abi: WATCH_ABI, data });
  if (functionName === 'roundOf' && w.failReads.has(Number(args![0]))) return { error: { code: 3, message: 'execution reverted' } };
  return { result: answerRead(data) };
}

function answerRead(data: Hex): Hex {
  if (isExtra(data)) return (answerExtra(w.extras, data) as { result: Hex }).result;
  const { functionName, args } = decodeFunctionData({ abi: WATCH_ABI, data });
  let result: Hex;
  if (functionName === 'roundCount') result = encodeAbiParameters([{ type: 'uint256' }], [BigInt(w.rounds.length)]);
  else if (functionName === 'DURATION') result = encodeAbiParameters([{ type: 'uint64' }], [900n]);
  else result = encodeFunctionResult({ abi: WATCH_ABI, functionName: 'roundOf', result: roundResult(w.rounds[Number(args![0]) - 1]) });
  return result;
}

function deps(): WatchDeps {
  return {
    net: makeNet(fakeFetch, () => w.now, async () => {}, w.now + 120_000, 15),
    state: {
      acquire: async () => ({ ok: true as const, token: 1, meta: structuredClone(w.meta) }),
      commit: async (_t, m) => {
        w.meta = structuredClone(m);
        return { ok: true };
      },
      advanceHcCursor: async (from, next) => {
        if (w.meta.hcCursor !== from) return { ok: false };
        w.meta.hcCursor = next;
        return { ok: true };
      },
    },
    hmac: async () => 'ab'.repeat(32),
    telegram: async (text) => {
      w.messages.push(text);
      return w.telegramOk;
    },
    ping: async (kind, body) => {
      w.pings.push({ kind, body });
      return w.hcAccept.length > 0 ? w.hcAccept.shift()! : true;
    },
  };
}

const run = () => runWatch(cfg, deps());
const active = (start: number, up = 1n, down = 1n): R => ({ start, status: STATUS.Active, up, down });

beforeEach(() => {
  w = { now: 0, rounds: [], missing: new Set(), telegramOk: true, messages: [], pings: [], meta: structuredClone(INITIAL_META), rpcDown: false, dsRequests: 0, rpcItems: 0, failReads: new Set(), extras: freshExtras([HOUSE1, HOUSE2]), hcAccept: [] };
});

const at = (closeTime: number, afterS: number) => (w.now = (closeTime + afterS) * 1000);

describe('unsettled rounds', () => {
  it('flags a two-sided round unsettled 30 minutes after close, once, saying only what the API returned when both reports exist', async () => {
    w.rounds = [active(C - 900)];
    at(C, UNSETTLED_ALERT_S - 1);
    expect((await run()).status).toBe('quiet');
    expect(w.messages).toEqual([]);

    at(C, UNSETTLED_ALERT_S);
    const o = await run();
    expect(o.status).toBe('alerting');
    expect(w.messages).toHaveLength(1);
    expect(w.messages[0]).toContain('Round 1 is UNSETTLED 30 min after close');
    expect(w.messages[0]).toContain('The API returned reports for both seconds');
    // Codex T2.0d r5: reports existing is not proof they verify or that anyone can settle (a fee manager or a
    // changed verifier configuration stops settlement with both reports published); the watch checks neither.
    expect(w.messages[0]).not.toMatch(/DELIVERY failure|Anyone with Data Streams access can settle/);
    expect(w.messages[0]).toContain('did not verify them on chain');
    expect(w.pings.at(-1)?.kind).toBe('fail');

    at(C, UNSETTLED_ALERT_S + 300);
    await run();
    expect(w.messages).toHaveLength(1); // said once
    expect(w.pings.at(-1)?.kind).toBe('fail'); // still in the condition
  });

  it('says when Chainlink has no report for a second, so it will refund whatever anyone does', async () => {
    w.rounds = [active(C - 900)];
    w.missing.add(C);
    at(C, UNSETTLED_ALERT_S);
    await run();
    expect(w.messages[0]).toContain(`close ${new Date(C * 1000).toISOString().replace('.000Z', 'Z')} missing`);
    expect(w.messages[0]).toContain('cannot settle and refunds NoPrice');
  });

  it('never flags an honest round, a one-sided round, or a round before 30 minutes', async () => {
    w.rounds = [
      { start: C - 900, status: STATUS.Settled, up: 1n, down: 1n },
      active(C - 900, 5n, 0n), // one-sided: refunds OneSided by design
      { start: C - 900, status: STATUS.Refunded, reason: REFUND_REASON.Tie, up: 1n, down: 1n },
    ];
    at(C, 3 * 3600);
    expect(await run()).toMatchObject({ status: 'quiet', conditions: [] });
    expect(w.messages).toEqual([]);
    expect(w.pings).toEqual([{ kind: 'ok', body: 'mako-rounds-watch quiet' }]);
  });
});

describe('NoPrice refunds', () => {
  it('flags every NoPrice refund once, with the report state', async () => {
    w.rounds = [{ start: C - 900, status: STATUS.Refunded, reason: REFUND_REASON.NoPrice, up: 1n, down: 1n }];
    at(C, 86_400 + 60);
    await run();
    expect(w.messages[0]).toContain('Round 1 REFUNDED NoPrice');
    expect(w.messages[0]).toMatch(/the Data Streams API returned: start \S+ exists, close \S+ exists\.$/);
    await run();
    expect(w.messages).toHaveLength(1);
  });
});

describe('delivery', () => {
  it('retries an alert Telegram did not confirm, and sends it to Healthchecks meanwhile', async () => {
    w.rounds = [active(C - 900)];
    w.telegramOk = false;
    at(C, UNSETTLED_ALERT_S);
    expect((await run()).status).toBe('telegram-failed');
    expect(w.pings.at(-1)).toMatchObject({ kind: 'fail', body: expect.stringContaining('TELEGRAM DELIVERY FAILED') });
    expect(w.pings.at(-1)?.body).toContain('Round 1 is UNSETTLED');
    w.telegramOk = true;
    at(C, UNSETTLED_ALERT_S + 300);
    await run();
    expect(w.messages).toHaveLength(2); // retried, then confirmed
    await run();
    expect(w.messages).toHaveLength(2);
  });

  it('an RPC outage sends no ping (Healthchecks catches a lasting one by its absence)', async () => {
    w.rounds = [active(C - 900)];
    w.rpcDown = true;
    at(C, UNSETTLED_ALERT_S);
    expect((await run()).status).toBe('rpc-error');
    expect(w.pings).toEqual([]);
  });

  it('moves its history cursor past every id it read, and keeps only active rounds to re-read', async () => {
    w.rounds = [
      { start: C - 900, status: STATUS.Settled, up: 1n, down: 1n },
      active(C - 900),
      { start: C - 900, status: STATUS.Settled, up: 1n, down: 1n },
    ];
    at(C, 60);
    await run();
    expect(w.meta.historyCursor).toBe(4);
    expect(w.meta.active).toEqual([2]);
  });

  it('never lets the Data Streams secret or the endpoints into a message or a ping', async () => {
    w.rounds = [active(C - 900), { start: C - 900, status: STATUS.Refunded, reason: REFUND_REASON.NoPrice, up: 1n, down: 1n }];
    w.telegramOk = false;
    at(C, 86_400 + 60);
    await run();
    const all = JSON.stringify([w.messages, w.pings, w.meta]);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain('APIKEY');
    expect(all).not.toContain(RPC);
    expect(all).not.toContain(DS);
  });
});

// Codex T2.0d r1 regressions.
describe('an old open round never hides later ones', () => {
  it('reports a later unsettled round and a later NoPrice refund behind a round left open and 41 finished ones', async () => {
    const settled = (): R => ({ start: C - 900, status: STATUS.Settled, up: 1n, down: 1n });
    const late = C + 10 * 86_400;
    w.rounds = [active(C - 900)]; // round 1: two-sided, never settled, never refunded
    for (let i = 0; i < 41; i++) w.rounds.push(settled());
    w.rounds.push(active(late - 900)); // round 43
    w.rounds.push({ start: late - 900, status: STATUS.Refunded, reason: REFUND_REASON.NoPrice, up: 1n, down: 1n }); // 44
    at(late, UNSETTLED_ALERT_S);
    for (let i = 0; i < 4; i++) {
      await run();
      w.now += 300_000;
    }
    const all = w.messages.join('\n');
    expect(all).toContain('Round 1 is UNSETTLED');
    expect(all).toContain('Round 43 is UNSETTLED');
    expect(all).toContain('Round 44 REFUNDED NoPrice');
  });
});

describe('report checks rotate while Telegram is down', () => {
  it('gives every due round its report states within a bounded number of runs', async () => {
    w.rounds = Array.from({ length: 9 }, () => active(C - 900));
    w.telegramOk = false;
    at(C, UNSETTLED_ALERT_S);
    for (let i = 0; i < 3; i++) {
      await run();
      w.now += 300_000;
    }
    const body = w.pings.at(-1)?.body ?? '';
    for (let id = 1; id <= 9; id++) expect(body).toMatch(new RegExp(`Round ${id} is UNSETTLED[^\\n]*start \\S+ exists, close \\S+ exists`));
    expect(w.pings.at(-1)?.kind).toBe('fail');
  });
});

describe('a NoPrice alert states only what the API returned', () => {
  it('makes no causal claim whether the reports exist now or could not be checked', async () => {
    w.rounds = [
      { start: C - 900, status: STATUS.Refunded, reason: REFUND_REASON.NoPrice, up: 1n, down: 1n },
      { start: C - 1800, status: STATUS.Refunded, reason: REFUND_REASON.NoPrice, up: 1n, down: 1n },
    ];
    w.missing.add(C - 900); // round 2's close second: missing
    at(C, 86_400 + 60);
    await run();
    const text = w.messages.join('\n');
    expect(text).toContain('Round 1 REFUNDED NoPrice. At ');
    expect(text).toContain('Round 2 REFUNDED NoPrice. At ');
    expect(text).not.toMatch(/because|nobody delivered|no one could have|DELIVERY failure/);
  });
});

describe('report checks are not repeated needlessly', () => {
  it('reuses a check for 30 minutes while Telegram is down, then checks again', async () => {
    w.rounds = [active(C - 900)];
    w.telegramOk = false;
    at(C, UNSETTLED_ALERT_S);
    await run();
    expect(w.dsRequests).toBe(2);
    w.now += 25 * 60_000;
    await run();
    expect(w.dsRequests).toBe(2);
    w.now += 5 * 60_000;
    await run();
    expect(w.dsRequests).toBe(4);
  });
});

// Codex T2.0d r2 regressions: a Telegram outage can queue any number of NoPrice alerts, and none of them,
// nor any active round, may be dropped.
describe('nothing is dropped behind a NoPrice backlog', () => {
  const noPrice = (): R => ({ start: C - 900, status: STATUS.Refunded, reason: REFUND_REASON.NoPrice, up: 1n, down: 1n });

  it('keeps a later active round first seen before its threshold, and reports it once due', async () => {
    const late = C + 3600;
    w.rounds = Array.from({ length: 40 }, noPrice);
    w.rounds.push(active(late - 900)); // round 41, not yet due when first seen
    w.telegramOk = false;
    at(late, 60);
    for (let i = 0; i < 3; i++) {
      await run();
      w.now += 300_000;
    }
    expect(w.meta.active).toContain(41);
    at(late, UNSETTLED_ALERT_S);
    for (let i = 0; i < 12; i++) {
      await run();
      w.now += 300_000;
    }
    const body = w.pings.at(-1)?.body ?? '';
    expect(body).toMatch(/Round 41 is UNSETTLED[^\n]*start \S+ exists, close \S+ exists/);
  });

  it('keeps a 41st NoPrice alert, checks it, and delivers every one once Telegram is back', async () => {
    w.rounds = Array.from({ length: 41 }, noPrice);
    w.telegramOk = false;
    at(C, 86_400 + 60);
    for (let i = 0; i < 12; i++) {
      await run();
      w.now += 300_000;
    }
    expect(Object.keys(w.meta.noPrice)).toHaveLength(41);
    expect(w.pings.at(-1)?.body).toMatch(/Round 41 REFUNDED NoPrice\. At [^\n]*start \S+ exists, close \S+ exists/);
    w.telegramOk = true;
    for (let i = 0; i < 6; i++) {
      await run();
      w.now += 300_000;
    }
    expect(Object.keys(w.meta.noPrice)).toHaveLength(0);
    const all = w.messages.join('\n');
    for (let id = 1; id <= 41; id++) expect(all).toContain(`Round ${id} REFUNDED NoPrice`);
  });
});

describe('more active rounds than one read covers', () => {
  it('rotates the reads so every one is checked and alerted, dropping none', async () => {
    w.rounds = Array.from({ length: 45 }, () => active(C - 900));
    at(C, 60);
    await run(); // reads 1-40
    await run(); // reads 41-45 as new ids; all 45 now active
    expect(w.meta.active).toHaveLength(45);
    at(C, UNSETTLED_ALERT_S);
    for (let i = 0; i < 20; i++) {
      await run();
      w.now += 300_000;
    }
    const all = w.messages.join('\n');
    for (let id = 1; id <= 45; id++) expect(all).toContain(`Round ${id} is UNSETTLED`);
  });
});

// Codex T2.0d r3 regression: with Telegram down, a backlog larger than Healthchecks stores must page through
// every alert line across pings, not repeat the same prefix.
describe('Healthchecks pages through a backlog larger than it stores', () => {
  it('shows the tail round with both report states in a later ping, every body within 100,000 bytes', async () => {
    const N = 800;
    w.rounds = Array.from({ length: N }, () => ({ start: C - 900, status: STATUS.Refunded, reason: REFUND_REASON.NoPrice, up: 1n, down: 1n }));
    w.telegramOk = false;
    at(C, 86_400 + 60);
    // 4 report checks a run, re-checked after 30 minutes: runs a minute apart so checks keep pace.
    for (let i = 0; i < Math.ceil(N / 4) + 4; i++) {
      await run();
      w.now += 60_000;
    }
    const sizes = w.pings.map((p) => new TextEncoder().encode(p.body).length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(100_000);
    const body = w.pings.at(-1)!.body;
    const total = body.match(/: (\d+) of (\d+) alert lines/);
    // the count includes the wallet and slot lines the ping carries whole (adversary pass 16)
    const whole = body.split('\n').filter((l) => /^(Wallet |Rounds slot |\d+ older missed)/.test(l)).length;
    expect(Number(total?.[2])).toBe(N + whole); // every round line has its report check by now
    expect(Number(total?.[1])).toBeLessThan(N); // and one ping cannot carry them all
    const tail = new RegExp(`Round ${N} REFUNDED NoPrice\\. At [^\\n]*start \\S+ exists, close \\S+ exists\\.`);
    expect(w.pings.slice(-3).some((p) => tail.test(p.body))).toBe(true);
  }, 120_000);
});

// Codex T2.0d r4 regression: the page cursor is a delivery cursor. A page Healthchecks did not accept (timeout,
// 429, 5xx) is sent again; the next page is not selected until Healthchecks has this one.
describe('a Healthchecks page that was not accepted is sent again', () => {
  const pageOf = (body: string) => [...body.matchAll(/Round (\d+) REFUNDED/g)].map((m) => Number(m[1]));
  it('repeats page A after a rejected ping and moves to page B only after A is accepted', async () => {
    const N = 800;
    w.rounds = Array.from({ length: N }, () => ({ start: C - 900, status: STATUS.Refunded, reason: REFUND_REASON.NoPrice, up: 1n, down: 1n }));
    w.telegramOk = false;
    at(C, 86_400 + 60);
    // Let every round get its report check first, so the alert lines stop changing between runs.
    for (let i = 0; i < Math.ceil(N / 4) + 4; i++) {
      await run();
      w.now += 60_000;
    }
    const start = w.meta.hcCursor;
    w.hcAccept = [false];
    await run(); // page A, rejected
    const a1 = pageOf(w.pings.at(-1)!.body);
    expect(w.meta.hcCursor).toBe(start);
    w.now += 60_000;
    await run(); // page A again, accepted this time
    const a2 = pageOf(w.pings.at(-1)!.body);
    expect(a2).toEqual(a1);
    expect(w.meta.hcCursor).not.toBe(start);
    w.now += 60_000;
    await run(); // page B
    const b = pageOf(w.pings.at(-1)!.body);
    // Lines run in round order and pages wrap, so page B begins at the round right after page A's last one.
    for (let i = 1; i < a1.length; i++) expect(a1[i]).toBe((a1[i - 1] % N) + 1);
    expect(b[0]).toBe((a1.at(-1)! % N) + 1);
  }, 120_000);

  it('a cursor someone else already moved is not moved again', async () => {
    w.meta.hcCursor = 7;
    const d = deps();
    expect(await d.state.advanceHcCursor(3, 9)).toEqual({ ok: false });
    expect(w.meta.hcCursor).toBe(7);
    expect(await d.state.advanceHcCursor(7, 9)).toEqual({ ok: true });
    expect(w.meta.hcCursor).toBe(9);
  });
});

// The public Monad RPC refuses JSON-RPC items beyond 15 a second (measured 2026-09-29), so every multi-read
// goes through one Multicall3 item.
describe('reads stay within the public RPC limit', () => {
  it('reads 80 rounds in one run with at most 4 JSON-RPC items (the 4th is the wallet balances and house state)', async () => {
    w.rounds = Array.from({ length: 80 }, () => active(C - 900));
    at(C, 60);
    for (let i = 0; i < 3; i++) {
      w.rpcItems = 0;
      await run();
      expect(w.rpcItems).toBeLessThanOrEqual(4);
      w.now += 300_000;
    }
    expect(w.meta.active).toHaveLength(80);
  });

  it('a failed read of a round that exists fails the run: reported, never skipped', async () => {
    w.rounds = [active(C - 900), active(C - 900)];
    w.failReads.add(2);
    at(C, UNSETTLED_ALERT_S);
    expect((await run()).status).toBe('rpc-error');
  });
});

describe('what counts as Healthchecks accepting a ping', () => {
  const h = new Headers();
  it('only HTTP 2xx with the body "OK"', () => {
    expect(healthchecksAccepted({ ok: true, status: 200, headers: h, text: 'OK' })).toBe(true);
    expect(healthchecksAccepted({ ok: true, status: 200, headers: h, text: 'OK\n' })).toBe(true);
    expect(healthchecksAccepted({ ok: true, status: 200, headers: h, text: 'OK (not found)' })).toBe(false);
    expect(healthchecksAccepted({ ok: false, kind: 'http', status: 404, headers: h, text: 'not found' })).toBe(false);
    expect(healthchecksAccepted({ ok: false, kind: 'rate_limited', status: 429, headers: h, text: 'rate limited' })).toBe(false);
    expect(healthchecksAccepted({ ok: false, kind: 'http', status: 503, headers: h, text: 'OK' })).toBe(false);
    expect(healthchecksAccepted({ ok: false, kind: 'timeout' })).toBe(false);
  });
});
