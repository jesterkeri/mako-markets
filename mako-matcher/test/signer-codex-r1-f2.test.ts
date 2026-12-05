// Codex SIGNER R1 F2: a re-check's result and a failure marker belong to one BOOKING (its `seq`), not to a hash. An outcome
// removes a booking without a tombstone, and the same signed order can be booked again; the old look must not cancel the
// new booking, and an old booking's first sighting must not count toward dropping the new one.
import { beforeEach, describe, expect, it } from 'vitest';
import { encodeFunctionResult, type Hex } from 'viem';
import { EXCHANGE_ABI } from '../src/abi';
import { deleteByHash, insertOrder } from '../src/book';
import { runInDurableObject } from 'cloudflare:test';
import { fresh, type Harness } from './harness';
import { ids, OWNER, regAccount } from './advsig3-support';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

const FALSE = encodeFunctionResult({ abi: EXCHANGE_ABI, functionName: 'isValidOrderSignature', result: false } as never);
const sqlNow = () => h.state!.storage.sql;
const seqOf = async (hash: Hex) => (await h.sql<{ seq: number }>(`SELECT seq FROM orders WHERE hash = ?`, hash))[0]?.seq;
const marker = async (hash: Hex) => (await h.sql<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, `signer_fail:${hash}`)).length;

async function setup() {
  const a = await regAccount(h, 1);
  h.w.block = 5010n;
  h.w.logSigner(a.order.maker, OWNER, 5005n);
  return a;
}

/// What a non-tombstoning removal (an outcome's delete) followed by the client's re-send does: a newer booking of the same hash.
function rebook(a: Awaited<ReturnType<typeof setup>>) {
  const row = sqlNow().exec<{ fee: string; filled: string }>(`SELECT fee, filled FROM orders WHERE hash = ?`, a.hash).toArray()[0];
  deleteByHash(sqlNow(), a.hash);
  insertOrder(sqlNow(), a.order, a.hash, a.signature, BigInt(row.fee), BigInt(row.filled), h.w.nowMs + 1_000);
}

describe('Codex R1 F2: results are bound to the booking they were read for', () => {
  it('a look whose booking is replaced while its chain read waits does not cancel the replacement', async () => {
    const a = await setup();
    // A first sighting of the old booking.
    h.w.override = (name) => (name === 'isValidOrderSignature' ? FALSE : null);
    h.w.nowMs += 10_000;
    await h.tick();
    expect(await marker(a.hash)).toBe(1);
    const oldSeq = await seqOf(a.hash);
    // The next look is gated at its first chain read; meanwhile the booking is removed and booked again, then the read answers invalid.
    const inner = h.deps.fetch;
    let gated = false;
    h.deps.fetch = async (i, x) => {
      if (!gated) {
        gated = true;
        rebook(a);
      }
      return inner(i, x);
    };
    h.w.nowMs += 10_000;
    await h.tick();
    h.deps.fetch = inner;
    h.w.override = null;
    expect(gated, 'the swap ran during the look').toBe(true);
    expect(await seqOf(a.hash)).not.toBe(oldSeq);
    expect(await ids(h), 'the old look cancelled the new booking').toEqual([a.hash]);
  });

  it('a marker left by an older booking does not count: the new booking needs its own two sightings', async () => {
    const a = await setup();
    h.w.override = (name) => (name === 'isValidOrderSignature' ? FALSE : null);
    h.w.nowMs += 10_000;
    await h.tick();
    expect(await marker(a.hash)).toBe(1);
    h.w.override = null;
    await runInDurableObject(h.stub, () => rebook(a));
    // the account is queued again by its first sighting; one failing look
    h.w.override = (name) => (name === 'isValidOrderSignature' ? FALSE : null);
    h.w.nowMs += 10_000;
    await h.tick();
    expect(await ids(h), 'dropped on one sighting of the new booking').toEqual([a.hash]);
    h.w.nowMs += 10_000;
    await h.tick();
    expect(await ids(h), 'its own second sighting drops it').toEqual([]);
  });
});
