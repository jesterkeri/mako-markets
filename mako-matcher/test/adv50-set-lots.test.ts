// Adversary R50: mint and merge matching at LOT granularity (0.01 share) with several options. Oracle: any common fill
// q (in lots) that leaves the taker and every chosen maker 0 or >= 10 shares, with one usable order per other option
// whose prices sum within the taker's limit and 100. propose must find a match whenever one exists.
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { BookOrder } from '../src/book';
import { propose, type MatchOpts } from '../src/match';

const NOW_S = 1_999_900_000;
const LOT = 10_000n;
const MINL = 1000;
const W = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Hex;

function mk(seq: number, maker: number, option: number, isBuy: boolean, price: number, lots: number): BookOrder {
  const size = BigInt(lots) * LOT;
  return {
    seq, hash: `0x${seq.toString(16).padStart(64, '0')}` as Hex, salt: 1n, marketId: 1n, expiration: 2_000_000_000n, nonce: 0n,
    signature: '0x11' as Hex, fee: 0n, createdAt: 0, size, filled: 0n, remaining: size, maker: W(maker), option, isBuy, price, inFlight: false,
  } as unknown as BookOrder;
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const validLeft = (rem: number, f: number) => f > 0 && f <= rem && (f === rem || rem - f >= MINL);
const SIZES = [1000, 1001, 1002, 1005, 1010, 1500, 1999, 2000, 2001, 2002, 2500, 3000];
const TAKERS = [500, 1000, 1001, 1002, 1500, 2000, 2001, 3000];

describe('adversary R50: mint and merge at lot granularity', () => {
  for (const [nOpt, isBuy] of [[3, true], [3, false], [4, true], [4, false]] as const) {
    it(`${nOpt} options, ${isBuy ? 'mint' : 'merge'}: a legal set is always found`, () => {
      const r = rng(nOpt * 10 + (isBuy ? 1 : 2));
      const opts: MatchOpts = { nOptions: nOpt, nowSeconds: NOW_S, blocked: () => false };
      const bad: string[] = [];
      for (let round = 0; round < 400; round++) {
        const T = TAKERS[Math.floor(r() * TAKERS.length)];
        const limit = isBuy ? 40 + Math.floor(r() * 40) : 10 + Math.floor(r() * 40);
        const per: BookOrder[][] = Array.from({ length: nOpt }, () => []);
        const book: BookOrder[] = [];
        let seq = 1;
        for (let opt = 1; opt < nOpt; opt++) {
          const k = 1 + Math.floor(r() * 3);
          for (let i = 0; i < k; i++) {
            const o = mk(seq, 10 + seq, opt, isBuy, 5 + Math.floor(r() * 40), r() < 0.2 ? 1 + Math.floor(r() * 999) : SIZES[Math.floor(r() * SIZES.length)]);
            seq++;
            per[opt].push(o);
            book.push(o);
          }
        }
        const taker = mk(100, 1, 0, isBuy, limit, T);
        let exists = false;
        const walk = (opt: number, picked: BookOrder[]) => {
          if (exists) return;
          if (opt === nOpt) {
            const sum = picked.reduce((a, o) => a + o.price, 0);
            if (sum > 100) return;
            const tp = 100 - sum;
            if (isBuy ? tp > limit : tp < limit) return;
            for (let q = 1; q <= T; q++) if (validLeft(T, q) && picked.every((o) => validLeft(Number(o.remaining / LOT), q))) exists = true;
            return;
          }
          for (const o of per[opt]) walk(opt + 1, [...picked, o]);
        };
        walk(1, []);
        const p = propose(taker, [...book, taker], opts);
        if (exists && !p) bad.push(`T=${T} limit=${limit}: ${JSON.stringify(book.map((o) => [o.option, o.price, Number(o.remaining / LOT)]))} legal set exists, nothing proposed`);
        if (p) {
          const f = Number(p.takerFill / LOT);
          if (!validLeft(T, f)) bad.push(`taker fill ${f} of ${T} illegal`);
          p.makers.forEach((m) => {
            if (!validLeft(Number(m.remaining / LOT), f)) bad.push(`maker fill ${f} of ${m.remaining / LOT} illegal`);
          });
        }
      }
      expect(bad.slice(0, 3)).toEqual([]);
    });
  }
});
