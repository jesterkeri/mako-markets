// Adversary R50: direct matching at LOT granularity (0.01 share), not the half-share steps the earlier brute-force
// fuzz used. Intake accepts any size that is a multiple of 10^4 base units, so remainders such as 10.01 or 19.99
// shares are real. Oracle: reachable-sum search over at most 10 makers, each filling nothing, its whole remainder, or
// 1 lot to remainder - 10 shares, the taker's total being its whole remainder or 1 lot to remainder - 10 shares.
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { BookOrder } from '../src/book';
import { propose, type MatchOpts } from '../src/match';

const NOW_S = 1_999_900_000;
const LOT = 10_000n;
const MINL = 1000; // 10 shares in lots
const W = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Hex;

function mk(seq: number, maker: number, option: number, isBuy: boolean, price: number, lots: number): BookOrder {
  const size = BigInt(lots) * LOT;
  return {
    seq, hash: `0x${seq.toString(16).padStart(64, '0')}` as Hex, salt: 1n, marketId: 1n, expiration: 2_000_000_000n, nonce: 0n,
    signature: '0x11' as Hex, fee: 0n, createdAt: 0, size, filled: 0n, remaining: size, maker: W(maker), option, isBuy, price, inFlight: false,
  } as unknown as BookOrder;
}
const opts: MatchOpts = { nOptions: 2, nowSeconds: NOW_S, blocked: () => false };

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const validLeft = (rem: number, f: number) => f > 0 && f <= rem && (f === rem || rem - f >= MINL);

/// Is there a legal direct fill: <= 10 makers, each leaving itself 0 or >= 10 shares, summing to a total that leaves
/// the taker 0 or >= 10 shares?
function legalExists(T: number, rems: number[]): boolean {
  let reach: bigint[] = Array.from({ length: 11 }, (_, k) => (k === 0 ? 1n : 0n));
  for (const r of rems) {
    const next = reach.slice();
    for (let k = 0; k < 10; k++) {
      if (reach[k] === 0n) continue;
      for (let f = 1; f <= Math.min(r, T); f++) if (validLeft(r, f)) next[k + 1] |= reach[k] << BigInt(f);
    }
    reach = next;
  }
  let any = 0n;
  for (let k = 1; k <= 10; k++) any |= reach[k];
  for (let tf = 1; tf <= T; tf++) if (validLeft(T, tf) && ((any >> BigInt(tf)) & 1n) === 1n) return true;
  return false;
}

const SIZES = [1000, 1001, 1002, 1003, 1005, 1010, 1050, 1100, 1500, 1999, 2000, 2001, 2002, 2005, 2500, 3000];
const TAKERS = [1, 500, 999, 1000, 1001, 1002, 1003, 1500, 1999, 2000, 2001, 2002, 2500, 3000];

describe('adversary R50: direct matching at lot granularity', () => {
  it('finds a legal fill whenever one exists, and never an illegal one', () => {
    const r = rng(50);
    const bad: string[] = [];
    for (let round = 0; round < 1500; round++) {
      const T = TAKERS[Math.floor(r() * TAKERS.length)];
      const n = 1 + Math.floor(r() * 6);
      const rems: number[] = [];
      const book: BookOrder[] = [];
      for (let i = 0; i < n; i++) {
        const rem = r() < 0.3 ? 1 + Math.floor(r() * 999) : SIZES[Math.floor(r() * SIZES.length)];
        rems.push(rem);
        book.push(mk(i + 1, 10 + i, 0, false, 40 + Math.floor(r() * 3), rem));
      }
      const taker = mk(100, 1, 0, true, 60, T);
      const p = propose(taker, [...book, taker], opts);
      const want = legalExists(T, rems);
      if (want && !p) bad.push(`T=${T} rems=${JSON.stringify(rems)}: a legal fill exists, nothing proposed`);
      if (p) {
        const f = p.takerFill / LOT;
        if (!validLeft(T, Number(f))) bad.push(`T=${T} rems=${JSON.stringify(rems)}: taker fill ${f} lots leaves an illegal remainder`);
        p.makers.forEach((m, i) => {
          if (!validLeft(Number(m.remaining / LOT), Number(p.fills[i] / LOT))) bad.push(`T=${T} rems=${JSON.stringify(rems)}: maker ${i} fill leaves an illegal remainder`);
        });
        if (p.fills.reduce((a, b) => a + b, 0n) !== p.takerFill) bad.push('fills do not sum to takerFill');
        if (p.makers.length > 10) bad.push('more than 10 makers');
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });
});
