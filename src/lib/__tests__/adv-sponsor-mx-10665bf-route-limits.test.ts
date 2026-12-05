// Adversary on 10665bf (sponsor mx kinds). The real route, the real validators and the real aa-sponsor-limits SQL on
// PGlite (0002 + 0021), with only session, safe lookup, pending rows and the bundler build mocked. Goals: more than 20
// general or 4 exit operations in a day, one bucket moving the other, an exchange kind counted while the release record
// is empty or names another chain, and a database without migration 0021.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeFunctionData, type Address, type Hex } from 'viem';

const state = vi.hoisted(() => ({ pg: null as unknown, real: null as unknown }));
const mocks = vi.hoisted(() => ({
  getUserSession: vi.fn(),
  loadInFlightForSafe: vi.fn(),
  insertPending: vi.fn(),
  buildSponsoredUserOp: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/csrf', () => ({ checkSameOrigin: () => ({ ok: true }) }));
vi.mock('@/lib/user-session', () => ({ getUserSession: () => mocks.getUserSession() }));
vi.mock('@/db/client', () => ({
  get db() {
    const real = state.real as ReturnType<typeof drizzle>;
    return {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ safeAddress: '0x1111111111111111111111111111111111111111' }] }) }) }),
      execute: (q: Parameters<typeof real.execute>[0]) => real.execute(q).then((r) => r.rows),
    };
  },
}));
vi.mock('@/lib/aa-pending-user-ops', () => ({
  loadInFlightForSafe: (a: unknown) => mocks.loadInFlightForSafe(a),
  insertPending: (a: unknown) => mocks.insertPending(a),
}));
vi.mock('@/lib/user-op', async (importActual) => ({ ...(await importActual<typeof import('../user-op')>()), buildSponsoredUserOp: (a: unknown) => mocks.buildSponsoredUserOp(a) }));

import { POST } from '../../app/api/aa/sponsor/route';
import { exchangeSponsoredAbi } from '../exchange-abi-fragments';
import { setExchangeReleasesForTest } from '../exchange-release-record';

const MIGRATIONS = join(__dirname, '../../db/migrations');
const migration = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8').replaceAll('--> statement-breakpoint', '');
const USER = '11111111-1111-4111-8111-111111111111';
const EXCHANGE = '0xe8c0000000000000000000000000000000000001' as Address;
const SAFE = '0x1111111111111111111111111111111111111111' as Address;
const EOA = '0x2222222222222222222222222222222222222222' as Address;
const release = { chainId: 10143, address: EXCHANGE, deployBlock: 1, deployTx: `0x${'11'.repeat(32)}` as Hex, sourceCommit: 't', runtimeCodeHash: `0x${'22'.repeat(32)}` as Hex };
const enc = (functionName: string, args: readonly unknown[]): Hex => encodeFunctionData({ abi: exchangeSponsoredAbi, functionName, args } as never);
const one = (kind: string, data: Hex) => ({ kind, chainId: 10143, call: { to: EXCHANGE, value: '0x0', data } });
const mkReq = (body: unknown) =>
  new Request('http://localhost/api/aa/sponsor', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost', 'x-mako-eoa': EOA },
    body: JSON.stringify(body),
  });
// Distinct calldata per call so a retry is never handed back by step 6.
let n = 0;
const withdraw = () => one('mx_withdraw', enc('withdraw', [BigInt(++n)]));
const cancelAll = () => one('mx_cancel_all', enc('incrementNonce', []));
const mint = () => one('mx_mint', enc('mintSets', [BigInt(++n), 10_000n]));

let pg: PGlite;
const rows = async () =>
  (await (state.real as ReturnType<typeof drizzle>).execute(sql`SELECT count, ${sql.raw('exit_count')} AS exit_count FROM aa_sponsor_limits WHERE user_id = ${USER}::uuid`)).rows as { count: number; exit_count: number }[];

beforeAll(async () => {
  pg = new PGlite();
  state.real = drizzle(pg);
  await pg.exec('CREATE TABLE users (id uuid PRIMARY KEY)');
  await pg.exec(migration('0002_aa_pending_user_ops.sql'));
  await pg.exec(`INSERT INTO users VALUES ('${USER}')`);
  await pg.exec(migration('0021_aa_sponsor_exit_count.sql'));
});
afterAll(async () => {
  await pg.close();
});
beforeEach(async () => {
  await pg.exec('DELETE FROM aa_sponsor_limits');
  setExchangeReleasesForTest([release]);
  mocks.getUserSession.mockResolvedValue({ userId: USER, email: 'a@b.com', magicEoa: EOA, sessionId: 's-1' });
  mocks.loadInFlightForSafe.mockResolvedValue(null);
  mocks.buildSponsoredUserOp.mockResolvedValue({
    userOp: {
      sender: SAFE, nonce: '0x0', initCode: '0x', callData: '0xdeadbeef', callGasLimit: '0x1', verificationGasLimit: '0x1',
      preVerificationGas: '0x1', maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1', paymaster: '0x3333333333333333333333333333333333333333',
      paymasterVerificationGasLimit: '0x1', paymasterPostOpGasLimit: '0x1', paymasterData: '0x',
    },
    safeOpHash: ('0x' + 'aa'.repeat(32)) as Hex,
    userOpHash: ('0x' + 'bb'.repeat(32)) as Hex,
    validAfter: 0n,
    validUntil: 0xffffffffffffn,
  });
  mocks.insertPending.mockResolvedValue({ kind: 'inserted', id: '00000000-0000-0000-0000-000000000001', expiresAt: new Date(Date.now() + 300_000) });
});
afterEach(() => {
  setExchangeReleasesForTest(null);
  vi.clearAllMocks();
});

const statuses = async (make: () => unknown, times: number) => {
  const out: number[] = [];
  for (let i = 0; i < times; i++) out.push((await POST(mkReq(make()))).status);
  return out;
};

describe('buckets through the real route and SQL', () => {
  it('exactly 4 exit operations and 20 general ones are built in a day, mixed in any order, never fewer or more', async () => {
    const mixed: (() => unknown)[] = [];
    for (let i = 0; i < 6; i++) mixed.push(withdraw, cancelAll);
    for (let i = 0; i < 22; i++) mixed.push(mint);
    // shuffle deterministically
    let s = 12345;
    mixed.sort(() => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0), s / 2 ** 32 - 0.5));
    let ok = 0;
    for (const make of mixed) if ((await POST(mkReq(make()))).status === 200) ok++;
    expect(ok).toBe(24);
    expect(mocks.buildSponsoredUserOp).toHaveBeenCalledTimes(24);
  });

  it('a refused exit never touches the general count, and a refused general never touches the exit count', async () => {
    expect(await statuses(withdraw, 6)).toEqual([200, 200, 200, 200, 429, 429]);
    expect(await statuses(mint, 1)).toEqual([200]);
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0].count).toBe(1);
    expect(r[0].exit_count).toBe(6);
  });

  it('an empty record or one for another chain counts nothing, for a withdraw, a cancel-all and a mint', async () => {
    for (const rec of [[], [{ ...release, chainId: 1 }]]) {
      setExchangeReleasesForTest(rec);
      for (const make of [withdraw, cancelAll, mint]) {
        const res = await POST(mkReq(make()));
        expect([503, 403]).toContain(res.status);
      }
    }
    expect(await rows()).toEqual([]);
    expect(mocks.buildSponsoredUserOp).not.toHaveBeenCalled();
  });

});

describe('a database without migration 0021', () => {
  it('exit kinds are refused and counted nowhere, general kinds still work, and nothing moves', async () => {
    const old = new PGlite();
    await old.exec('CREATE TABLE users (id uuid PRIMARY KEY)');
    await old.exec(migration('0002_aa_pending_user_ops.sql'));
    await old.exec(`INSERT INTO users VALUES ('${USER}')`);
    const keep = state.real;
    state.real = drizzle(old);
    try {
      expect(await statuses(withdraw, 2)).toEqual([503, 503]);
      expect(await statuses(cancelAll, 2)).toEqual([503, 503]);
      expect(await statuses(mint, 2)).toEqual([200, 200]);
      const r = (await old.query<{ count: number }>('SELECT count FROM aa_sponsor_limits')).rows;
      expect(r).toEqual([{ count: 2 }]);
      expect(mocks.buildSponsoredUserOp).toHaveBeenCalledTimes(2);
    } finally {
      state.real = keep;
      await old.close();
    }
  });
});
