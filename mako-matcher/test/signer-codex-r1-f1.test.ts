// Codex SIGNER R1 F1: a check's verdict belongs to its order. One order's errored read must not stop the marker of
// another order that PASSED in the same look from being cleared, or an unrelated error lets a contradicted sighting
// delete a live order (A stale-fail; A passes while B errors; A stale-fail again: A has had no two looks in a row that failed).
import { beforeEach, describe, expect, it } from 'vitest';
import { encodeFunctionResult } from 'viem';
import { EXCHANGE_ABI } from '../src/abi';
import { fresh, type Harness } from './harness';
import { ids, OWNER, regAccount } from './advsig3-support';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

const FALSE = encodeFunctionResult({ abi: EXCHANGE_ABI, functionName: 'isValidOrderSignature', result: false } as never);
type V = 'pass' | 'fail' | 'error';

/// One tick whose exchange check answers per order of the account, in booking order.
async function look(verdicts: V[]) {
  let i = 0;
  const seen: number[] = [];
  h.w.override = (name) => {
    if (name !== 'isValidOrderSignature') return null;
    const idx = i++;
    seen.push(idx);
    const v = verdicts[idx];
    if (v === 'error') throw new Error('node did not answer');
    return v === 'fail' ? FALSE : null;
  };
  h.w.nowMs += 10_000;
  await h.tick();
  h.w.override = null;
  return seen;
}

const marker = async (hash: string) => (await h.sql<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, `signer_fail:${hash}`)).length;

async function two() {
  const a = await regAccount(h, 1); // A and B: the same Safe, the same registered signer
  const b = await regAccount(h, 1);
  h.w.block = 5010n;
  h.w.logSigner(a.order.maker, OWNER, 5005n);
  return { a, b };
}

describe('Codex R1 F1: per-order verdicts', () => {
  it('A stale-fail, then A passes while B errors, then A stale-fail again: A stays (its marker was cleared by the pass)', async () => {
    const { a, b } = await two();
    await look(['fail', 'pass']);
    expect(await marker(a.hash), 'first sighting kept').toBe(1);
    await look(['pass', 'error']);
    expect(await marker(a.hash), 'A passed, so its marker is cleared although B errored').toBe(0);
    await look(['fail', 'pass']);
    expect(await ids(h), 'one stale answer after a contradicting pass is a first sighting, not a drop').toEqual([a.hash, b.hash]);
    expect(await marker(a.hash)).toBe(1);
  });

  it('control: two real failures of A with no pass between still drop A', async () => {
    const { a, b } = await two();
    await look(['fail', 'pass']);
    await look(['fail', 'error']); // B errors; A fails a second time
    expect(await ids(h)).toEqual([b.hash]);
  });

  it('control: B, whose read errored, is retried next tick', async () => {
    const { a, b } = await two();
    await look(['pass', 'error']);
    expect(await marker(b.hash), 'an error is not a sighting').toBe(0);
    const seen = await look(['pass', 'fail']);
    expect(seen, 'both orders were read again').toEqual([0, 1]);
    expect(await marker(b.hash), 'B answered this time: a first sighting').toBe(1);
    await look(['pass', 'fail']);
    expect(await ids(h)).toEqual([a.hash]);
  });
});
