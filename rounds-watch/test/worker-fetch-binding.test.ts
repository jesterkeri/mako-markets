// The deployed Worker's own scheduled() wiring, run inside workerd. Deployed 2026-10-10, every run logged
// "rpc-error": index.ts passed the global `fetch` as a value and net.ts called it as `net.fetch(...)`, and
// workerd's fetch throws "Illegal invocation" when `this` is not the global scope, which net.ts reports as a
// network failure. Every other test injects its own fake fetch, so none could see it. The fake below throws
// exactly as workerd's does when called with a foreign `this`, so passing the bare global fails this test.
import { env } from 'cloudflare:workers';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, type Hex } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index';
import { AGGREGATE3_ABI, BLOCK_ABI } from '../src/multicall';
import { WATCH_ABI } from '../src/abi';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

const word = (n: bigint) => encodeAbiParameters([{ type: 'uint256' }], [n]);
const headSelectors = [
  encodeFunctionData({ abi: WATCH_ABI, functionName: 'roundCount' }),
  encodeFunctionData({ abi: WATCH_ABI, functionName: 'DURATION' }),
  encodeFunctionData({ abi: BLOCK_ABI, functionName: 'getBlockNumber' }),
  encodeFunctionData({ abi: BLOCK_ABI, functionName: 'getCurrentBlockTimestamp' }),
];

describe('scheduled() calls fetch the way workerd requires', () => {
  it('a run with no rounds is quiet and pings Healthchecks, with fetch called unbound', async () => {
    const calls: string[] = [];
    globalThis.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      if (this !== undefined && this !== globalThis) return Promise.reject(new TypeError('Illegal invocation'));
      const url = String(input);
      calls.push(url.startsWith('https://hc.example') ? 'healthchecks' : 'rpc');
      if (url.startsWith('https://hc.example')) return Promise.resolve(new Response('OK'));
      const c = JSON.parse(String(init?.body)) as { id: number; params: [{ to: Hex; data: Hex }] };
      // as the public Monad RPC answers since 2026-11-03: single calls only, any array body is refused
      if (Array.isArray(c)) return Promise.resolve(new Response('Restricted JSON RPC method', { status: 403 }));
      // Two Multicall3 requests. The head read: roundCount() = 0, DURATION() = 900 (a contract with no rounds yet, as
      // deployed today), then the block number and its time. The wallet balances and house state: every read answers
      // 1,000 MON (or 1,000 as a count).
      const inner = decodeFunctionData({ abi: AGGREGATE3_ABI, data: c.params[0].data }).args![0] as readonly { callData: Hex }[];
      const head = inner.length === 4 && headSelectors.every((s, i) => inner[i].callData.startsWith(s));
      const nowS = BigInt(Math.floor(Date.now() / 1000));
      const answers = head
        ? [word(0n), word(900n), word(nowS), word(nowS)].map((returnData) => ({ success: true, returnData }))
        : // its block time (pass 15 added it to this read) is now; every other read 1,000 MON
          inner.map((x) => ({ success: true, returnData: x.callData === headSelectors[3] ? word(nowS) : word(1000n * 10n ** 18n) }));
      return Promise.resolve(Response.json({ jsonrpc: '2.0', id: c.id, result: encodeFunctionResult({ abi: AGGREGATE3_ABI, functionName: 'aggregate3', result: answers }) }));
    } as typeof fetch;
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => void logs.push(String(m)));
    const testEnv: Env = {
      ...(env as unknown as Env),
      TELEGRAM_BOT_TOKEN: '1:test-only',
      TELEGRAM_CHAT_ID: '1',
      HEALTHCHECKS_PING_URL: 'https://hc.example/test-only',
      DATASTREAMS_API_KEY: 'test-only',
      DATASTREAMS_API_SECRET: 'test-only',
    };
    await worker.scheduled({ scheduledTime: Date.now(), cron: '*/5 * * * *', noRetry() {} } as ScheduledController, testEnv);
    expect(logs.map((l) => JSON.parse(l).watch)).toEqual(['quiet']);
    expect(calls).toEqual(['rpc', 'rpc', 'healthchecks']); // the head read (count, duration, block), then the balances: one call per request
  });
});
