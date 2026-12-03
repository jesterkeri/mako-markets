// Adversary R44. Plan 6.2 / 6.3: a transaction the settler can see would revert must not be broadcast. R38 made recovery
// look at the clock before it re-broadcasts a logged call, but it reads the clock once (`lateS`) and then awaits
// readPaused and readIsOperator before it broadcasts, with no look at the clock after them. R32 and Codex R10 F3 fixed
// the same shape on the first send ("the deadlines again, after every await"). With slow node reads the settler
// re-broadcasts a call whose orders expired by its own clock while it was reading: it mines, reverts Expired, and
// the operator pays the gas limit for a revert it could have foreseen.
import { parseTransaction } from 'viem';
import { describe, expect, it } from 'vitest';
import { rpc } from '../src/chain';
import { decodeMatch } from '../src/encode';
import { CHAIN_ID, EXCHANGE, makeFetch } from './fake';
import { DIRECT, rows, withSettler } from './settle-helpers';

const EXPIRY_S = 2_000_000_000; // directTakerBuy and directMakerSell in order-abi.json

async function scenario(callLatencyMs: number) {
  return withSettler(async (sql, r, mk) => {
    let slow = false;
    const base = makeFetch(r.w);
    const net = {
      fetch: (async (i: RequestInfo | URL, x?: RequestInit) => {
        const body = typeof x?.body === 'string' ? (JSON.parse(x.body) as { method?: string }) : {};
        if (slow && body.method === 'eth_call') r.w.nowMs += callLatencyMs; // a slow eth_call read
        return base(i, x);
      }) as typeof fetch,
      now: () => r.w.nowMs,
      deadlineAt: Number.MAX_SAFE_INTEGER,
    };
    const chain = { net, rpcUrl: 'https://rpc.test/', exchange: EXCHANGE, chainId: CHAIN_ID };
    r.over.chain = chain;
    const sentAt: number[] = [];
    let first = true;
    r.over.broadcast = async (raw) => {
      // only the match call counts: a zero-value replacement of the nonce is the right answer to a doomed call
      if (decodeMatch(parseTransaction(raw).data ?? '0x') !== null) sentAt.push(r.w.nowMs);
      if (first) {
        first = false;
        throw new Error('the node was unreachable');
      }
      const res = await rpc(net, chain.rpcUrl, 'eth_sendRawTransaction', [raw]);
      if (!res.ok) throw new Error(res.kind);
    };
    r.w.nowMs = (EXPIRY_S - 100) * 1000;
    const s = mk(sql);
    expect((await s.submit(DIRECT())).accepted).toBe(true);
    await s.run();
    expect(rows(sql, 'SELECT COUNT(*) AS n FROM in_flight')).toEqual([{ n: 1 }]);
    expect(sentAt).toHaveLength(1);
    // the node comes back 88 s later: the orders have 12 s left, outside the 10 s margin, so recovery re-broadcasts
    r.w.nowMs = (EXPIRY_S - 12) * 1000;
    slow = true;
    sentAt.length = 0;
    await s.run();
    const calls = r.w.sent.filter((x) => decodeMatch(x.input) !== null).length;
    return { sentAt, calls, expiryMs: EXPIRY_S * 1000 };
  });
}

describe('adversary R44: recovery does not re-broadcast a call whose orders expired while it read', () => {
  it('control: instant reads, the call is re-broadcast with 12 s left', async () => {
    const { sentAt, calls, expiryMs } = await scenario(0);
    expect(sentAt).toHaveLength(1);
    expect(sentAt[0]).toBeLessThan(expiryMs);
    expect(calls).toBe(1);
  });

  it('6 s per eth_call (paused, then isOperator): nothing is broadcast at or after the orders\' expiry', async () => {
    const { sentAt, expiryMs } = await scenario(6_000);
    expect(sentAt.filter((t) => t >= expiryMs)).toEqual([]);
  });
});
