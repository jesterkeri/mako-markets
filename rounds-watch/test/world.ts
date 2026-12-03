// A fake chain, Data Streams API, Telegram and Healthchecks for the alert tests (wallet balances, missed slots, the
// request budget). Nothing leaves the machine. The chain answers single JSON-RPC calls only, as the public Monad RPC
// does since 2026-11-03.

import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, type Hex } from 'viem';
import { WATCH_ABI } from '../src/abi';
import { makeNet } from '../src/net';
import { INITIAL_META, type Meta } from '../src/state';
import type { WatchConfig, WatchDeps } from '../src/run';
import { MAX_REQUESTS } from '../src/constants';
import { AGGREGATE3_ABI, MULTICALL3 } from '../src/multicall';
import { answerExtra, freshExtras, isExtra, MON, type ExtraWorld } from './extras-fake';
import { answerBlock } from './block-fake';
import fixture from '../../keeper/test/fixtures/fixture-btcusd-1789529160.json';

export const RPC = 'https://rpc.test';
export const DS = 'https://ds.test';
export const ROUNDS = '0x00000000000000000000000000000000000A11CE';
export const KEEPER = '0x87ADF596a31D6f30410f174577c1adec4a32319f';
export const HOUSE1 = '0xe490aB83c7f247BEC7d5E04Ce04bc48D6609b550';
export const HOUSE2 = '0xf301DdF76efb3F342e8c6b3b9Eb52B6D9851d801';
export const RESOLVER = '0xC8BF886f73E4371CBd8160EEA7683b8Da98190F1';
export const INTERVAL = 7200;
export { MON };

/// Test thresholds, deliberately round: 3 days of a 1 MON/day burn.
export const cfg: WatchConfig = {
  roundsAddress: ROUNDS,
  rpcUrl: RPC,
  datastreamsUrl: DS,
  datastreamsKey: 'APIKEY-never-print',
  datastreamsSecret: 'S3CRET-never-print',
  intervalS: INTERVAL,
  houses: [HOUSE1, HOUSE2],
  wallets: [
    { label: 'keeper', address: KEEPER, dailyBurnWei: MON, thresholdWei: 3n * MON },
    { label: 'house-1', address: HOUSE1, dailyBurnWei: MON / 2n, thresholdWei: (3n * MON) / 2n },
    { label: 'house-2', address: HOUSE2, dailyBurnWei: MON / 2n, thresholdWei: (3n * MON) / 2n },
    { label: 'resolver', address: RESOLVER, dailyBurnWei: 2n * MON, thresholdWei: 6n * MON },
  ],
};

export interface R {
  start: number;
  status: number;
  reason?: number;
  /// When it was booked (unix seconds); default start - 3600.
  open?: number;
  up: bigint;
  down: bigint;
}

export interface World {
  now: number;
  rounds: R[];
  missing: Set<number>;
  telegramOk: boolean;
  messages: string[];
  pings: { kind: string; body: string }[];
  meta: Meta;
  extras: ExtraWorld;
  rpcDown: boolean;
  requests: { rpc: number; ds: number };
  /// Seconds the node's head lags real time (a lagging node answers the state of an older block).
  headLagS?: number;
}

export const freshWorld = (): World => ({
  now: 0,
  rounds: [],
  missing: new Set(),
  telegramOk: true,
  messages: [],
  pings: [],
  meta: structuredClone(INITIAL_META),
  extras: freshExtras([HOUSE1, HOUSE2]),
  rpcDown: false,
  requests: { rpc: 0, ds: 0 },
});

function roundResult(r: R) {
  return {
    creator: '0x0000000000000000000000000000000000000C0C' as Hex,
    openTime: BigInt(r.open ?? r.start - 3600),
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

export function makeFetch(w: World): typeof fetch {
  const answerRead = (data: Hex): { ok: true; result: Hex } | { ok: false } => {
    if (isExtra(data)) return answerExtra(w.extras, data);
    const b = answerBlock(data, Math.floor(w.now / 1000) - (w.headLagS ?? 0));
    if (b) return { ok: true, result: b };
    const { functionName, args } = decodeFunctionData({ abi: WATCH_ABI, data });
    if (functionName === 'roundCount') return { ok: true, result: encodeAbiParameters([{ type: 'uint256' }], [BigInt(w.rounds.length)]) };
    if (functionName === 'DURATION') return { ok: true, result: encodeAbiParameters([{ type: 'uint64' }], [900n]) };
    return { ok: true, result: encodeFunctionResult({ abi: WATCH_ABI, functionName: 'roundOf', result: roundResult(w.rounds[Number(args![0]) - 1]) }) };
  };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(RPC)) {
      const c = JSON.parse(String(init?.body)) as { id: number; params: [{ to: Hex; data: Hex }] };
      if (Array.isArray(c)) return new Response('Restricted JSON RPC method', { status: 403 });
      w.requests.rpc++;
      if (w.rpcDown) return new Response('down', { status: 503 });
      const { to, data } = c.params[0];
      if (to.toLowerCase() === MULTICALL3.toLowerCase()) {
        const { args } = decodeFunctionData({ abi: AGGREGATE3_ABI, data });
        const calls = args![0] as readonly { target: Hex; callData: Hex }[];
        if (w.extras.down && calls.length > 0 && isExtra(calls[0].callData)) return new Response('down', { status: 503 });
        const results = calls.map((x) => {
          const a = answerRead(x.callData);
          return a.ok ? { success: true, returnData: a.result } : { success: false, returnData: '0x' as Hex };
        });
        return Response.json({ jsonrpc: '2.0', id: c.id, result: encodeFunctionResult({ abi: AGGREGATE3_ABI, functionName: 'aggregate3', result: results }) });
      }
      const a = answerRead(data);
      return Response.json({ jsonrpc: '2.0', id: c.id, result: a.ok ? a.result : '0x' });
    }
    if (url.startsWith(DS)) {
      w.requests.ds++;
      const b = Number(new URL(url).searchParams.get('timestamp'));
      if (w.missing.has(b)) return new Response('not found', { status: 404 });
      return Response.json({ report: { feedID: fixture.feedID, validFromTimestamp: b, observationsTimestamp: b, fullReport: fixture.fullReport } });
    }
    throw new Error('unexpected url');
  }) as typeof fetch;
}

export function deps(w: World): WatchDeps {
  return {
    net: makeNet(makeFetch(w), () => w.now, async () => {}, w.now + 120_000, MAX_REQUESTS),
    state: {
      acquire: async () => ({ ok: true as const, token: 1, meta: structuredClone(w.meta) }),
      commit: async (_t, m) => {
        w.meta = structuredClone(m);
        return { ok: true };
      },
      advanceHcCursor: async (from, next, owedAt = null) => {
        // as the Durable Object: the owed failure clears whether or not the cursor moves
        if (owedAt !== null && w.meta.failOwedAt === owedAt) w.meta.failOwedAt = null;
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
      return true;
    },
  };
}
