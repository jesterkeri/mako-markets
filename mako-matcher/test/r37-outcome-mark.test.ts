// Adversary R37 fix: outcomes_seen keeps the highest outcome id applied per settler epoch, not every id. A retry of the
// newest id, or any older id of the same epoch, is not applied again; a new epoch (the settler's storage was lost and
// its outbox ids restarted at 1) is applied from its first id.
import { beforeEach, describe, expect, it } from 'vitest';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});
const A = 'ab'.repeat(16);
const B = 'cd'.repeat(16);
const ASK = vec('directMakerSell');
const filled = async () => (await h.sql<{ filled: string }>(`SELECT filled FROM orders WHERE hash = ?`, ASK.hash))[0]?.filled;
const fill = (id: string) => h.call('POST', '/outcome', { body: { id, applied: [{ hash: ASK.hash, fill: '10000000' }], release: [ASK.hash] } });

describe('R37: one outcome mark per epoch', () => {
  it('a repeat or an older id of the same epoch is not applied; a new epoch is', async () => {
    fund(h.w, ASK.order, 10n ** 12n);
    expect((await h.place(ASK)).json).toMatchObject({ ok: true, booked: true });
    expect((await fill(`${A}-5`)).status).toBe(200);
    expect(await filled()).toBe('10000000');
    await fill(`${A}-5`); // the retry after a lost answer
    await fill(`${A}-4`); // older than the newest applied
    expect(await filled()).toBe('10000000');
    await fill(`${A}-6`);
    expect(await filled()).toBe('20000000');
    await fill(`${B}-1`); // a new settler storage
    expect(await filled()).toBe('30000000');
    expect(await h.sql('SELECT epoch, n FROM outcomes_seen ORDER BY epoch')).toEqual([
      { epoch: A, n: 6 },
      { epoch: B, n: 1 },
    ]);
  });
});
