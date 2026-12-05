// The sponsor limit buckets (plan OFFCHAIN_MATCHING_PLAN section 6.4, owner-approved exit allowance): the real
// aa-sponsor-limits SQL on PGlite with the committed 0002 table and the committed 0021 migration. The general bucket is
// the 20 a day; the exit bucket (mx_cancel_all, mx_withdraw) is 4 a day and the two never count against each other.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('server-only', () => ({}));
vi.mock('@/db/client', () => ({
  get db() {
    return state.db;
  },
}));

import { SPONSOR_CAP_PER_USER_PER_DAY, SPONSOR_EXIT_CAP_PER_USER_PER_DAY } from '../aa-constants';
import { decrementForRefund, incrementOrReject, SponsorExitNotReady } from '../aa-sponsor-limits';

const MIGRATIONS = join(__dirname, '../../db/migrations');
const migration = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8').replaceAll('--> statement-breakpoint', '');
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '22222222-2222-4222-8222-222222222222';
const CHAIN = 10143;

let pg: PGlite;
let real: ReturnType<typeof drizzle>;

beforeAll(async () => {
  pg = new PGlite();
  real = drizzle(pg);
  await pg.exec('CREATE TABLE users (id uuid PRIMARY KEY)');
  await pg.exec(migration('0002_aa_pending_user_ops.sql'));
  // The pre-0021 shape first: a row written by an older app instance must survive the migration with exit_count 0.
  await pg.exec(`INSERT INTO users VALUES ('${USER}'), ('${OTHER_USER}')`);
  await pg.exec(`INSERT INTO aa_sponsor_limits (user_id, chain_id, day, count) VALUES ('${OTHER_USER}', ${CHAIN}, '2020-01-01', 7)`);
  await pg.exec(migration('0021_aa_sponsor_exit_count.sql'));
  state.db = { execute: async (q: Parameters<typeof real.execute>[0]) => (await real.execute(q)).rows };
});
afterAll(async () => {
  await pg.close();
});
/// Today's UTC date as the database sees it: every increment returns it, and every refund names it.
let D = '';
beforeEach(async () => {
  await pg.exec(`DELETE FROM aa_sponsor_limits WHERE day = (now() AT TIME ZONE 'UTC')::date`);
  D = ((await real.execute(sql`SELECT ((now() AT TIME ZONE 'UTC')::date)::text AS d`)).rows[0] as { d: string }).d;
});

const today = async () =>
  (await real.execute(sql`SELECT count, exit_count FROM aa_sponsor_limits WHERE user_id = ${USER}::uuid AND day = (now() AT TIME ZONE 'UTC')::date`)).rows[0] as
    | { count: number; exit_count: number }
    | undefined;

describe('migration 0021', () => {
  it('backfills an existing row with exit_count 0 and refuses a negative value', async () => {
    const old = (await pg.query<{ count: number; exit_count: number }>(`SELECT count, exit_count FROM aa_sponsor_limits WHERE day = '2020-01-01'`)).rows[0];
    expect(old).toEqual({ count: 7, exit_count: 0 });
    await expect(pg.exec(`UPDATE aa_sponsor_limits SET exit_count = -1 WHERE day = '2020-01-01'`)).rejects.toThrow(/aa_sponsor_limits_exit_nonneg/);
  });
  it('is idempotent', async () => {
    await pg.exec(migration('0021_aa_sponsor_exit_count.sql'));
  });
});

describe('general bucket (unchanged behaviour)', () => {
  it('counts to 20, refuses the 21st, and never touches exit_count', async () => {
    for (let i = 1; i <= SPONSOR_CAP_PER_USER_PER_DAY; i++) {
      expect(await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'general' })).toEqual({ kind: 'within_cap', count: i, day: D });
    }
    expect(await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'general' })).toEqual({ kind: 'cap_exceeded', count: 21, day: D });
    expect(await today()).toEqual({ count: 21, exit_count: 0 });
  });
  it('a call with no bucket is the general bucket', async () => {
    expect(await incrementOrReject({ userId: USER, chainId: CHAIN })).toEqual({ kind: 'within_cap', count: 1, day: D });
    expect(await today()).toEqual({ count: 1, exit_count: 0 });
    await decrementForRefund({ userId: USER, chainId: CHAIN, day: D });
    expect(await today()).toEqual({ count: 0, exit_count: 0 });
  });
});

describe('exit bucket', () => {
  it('allows 4 a day, refuses the 5th, and never touches the general count', async () => {
    for (let i = 1; i <= SPONSOR_EXIT_CAP_PER_USER_PER_DAY; i++) {
      expect(await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'exit' })).toEqual({ kind: 'within_cap', count: i, day: D });
    }
    expect(await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'exit' })).toEqual({ kind: 'cap_exceeded', count: 5, day: D });
    expect(await today()).toEqual({ count: 0, exit_count: 5 });
  });

  it('is independent of the 20: a user at the general cap still has all 4 exit operations', async () => {
    for (let i = 0; i < SPONSOR_CAP_PER_USER_PER_DAY; i++) await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'general' });
    expect((await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'general' })).kind).toBe('cap_exceeded');
    for (let i = 1; i <= SPONSOR_EXIT_CAP_PER_USER_PER_DAY; i++) {
      expect(await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'exit' })).toEqual({ kind: 'within_cap', count: i, day: D });
    }
  });

  it('and the exit cap being spent leaves all 20 general operations', async () => {
    for (let i = 0; i < 5; i++) await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'exit' });
    for (let i = 1; i <= SPONSOR_CAP_PER_USER_PER_DAY; i++) {
      expect(await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'general' })).toEqual({ kind: 'within_cap', count: i, day: D });
    }
  });

  it('is per account: another user starts at zero', async () => {
    for (let i = 0; i < 5; i++) await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'exit' });
    expect(await incrementOrReject({ userId: OTHER_USER, chainId: CHAIN, bucket: 'exit' })).toEqual({ kind: 'within_cap', count: 1, day: D });
  });
});

describe('refund', () => {
  it('decrements the bucket it is told, not the other', async () => {
    await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'general' });
    await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'general' });
    await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'exit' });
    await decrementForRefund({ userId: USER, chainId: CHAIN, bucket: 'exit', day: D });
    expect(await today()).toEqual({ count: 2, exit_count: 0 });
    await decrementForRefund({ userId: USER, chainId: CHAIN, bucket: 'general', day: D });
    expect(await today()).toEqual({ count: 1, exit_count: 0 });
  });

  it('never goes below zero, even twice', async () => {
    await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'exit' });
    await decrementForRefund({ userId: USER, chainId: CHAIN, bucket: 'exit', day: D });
    await decrementForRefund({ userId: USER, chainId: CHAIN, bucket: 'exit', day: D });
    expect(await today()).toEqual({ count: 0, exit_count: 0 });
  });

  it('a refunded exit operation frees its slot', async () => {
    for (let i = 0; i < SPONSOR_EXIT_CAP_PER_USER_PER_DAY; i++) await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'exit' });
    await decrementForRefund({ userId: USER, chainId: CHAIN, bucket: 'exit', day: D });
    expect(await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'exit' })).toEqual({ kind: 'within_cap', count: 4, day: D });
  });
});

describe('a refund that lands after UTC midnight (Codex SPONSOR_MX R1 F1)', () => {
  const YESTERDAY = "((now() AT TIME ZONE 'UTC')::date - 1)";
  it('returns the count to the day it was taken from; the new day keeps its cap', async () => {
    // An exit increment taken yesterday, just before midnight, whose request stalls...
    await pg.exec(`INSERT INTO aa_sponsor_limits (user_id, chain_id, day, count, exit_count) VALUES ('${USER}', ${CHAIN}, ${YESTERDAY}, 3, 1)`);
    const yesterday = ((await real.execute(sql.raw(`SELECT (${YESTERDAY})::text AS d`))).rows[0] as { d: string }).d;
    // ...then today's four exit operations and twenty general ones are all spent...
    for (let i = 0; i < SPONSOR_EXIT_CAP_PER_USER_PER_DAY; i++) await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'exit' });
    for (let i = 0; i < SPONSOR_CAP_PER_USER_PER_DAY; i++) await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'general' });
    // ...and the stalled request now refunds, in both buckets (each path refunds the bucket it took from).
    await decrementForRefund({ userId: USER, chainId: CHAIN, bucket: 'exit', day: yesterday });
    await decrementForRefund({ userId: USER, chainId: CHAIN, bucket: 'general', day: yesterday });
    expect(await today()).toEqual({ count: SPONSOR_CAP_PER_USER_PER_DAY, exit_count: SPONSOR_EXIT_CAP_PER_USER_PER_DAY });
    expect((await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'exit' })).kind).toBe('cap_exceeded');
    expect((await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'general' })).kind).toBe('cap_exceeded');
    const old = (await real.execute(sql.raw(`SELECT count, exit_count FROM aa_sponsor_limits WHERE user_id = '${USER}' AND day = ${YESTERDAY}`))).rows[0];
    expect(old).toEqual({ count: 2, exit_count: 0 });
    await pg.exec(`DELETE FROM aa_sponsor_limits WHERE day = ${YESTERDAY}`);
  });
});

describe('rollout order (Codex SPONSOR_MX R1 F2)', () => {
  it('code first, on the pre-0021 table: an exit is refused as not ready and writes nothing; the general bucket works', async () => {
    const old = new PGlite();
    const oldDb = drizzle(old);
    const saved = state.db;
    try {
      await old.exec('CREATE TABLE users (id uuid PRIMARY KEY)');
      await old.exec(migration('0002_aa_pending_user_ops.sql'));
      await old.exec(`INSERT INTO users VALUES ('${USER}')`);
      state.db = { execute: async (q: Parameters<typeof oldDb.execute>[0]) => (await oldDb.execute(q)).rows };
      await expect(incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'exit' })).rejects.toBeInstanceOf(SponsorExitNotReady);
      expect((await old.query(`SELECT count(*)::int AS n FROM aa_sponsor_limits`)).rows).toEqual([{ n: 0 }]);
      const g = await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'general' });
      expect(g).toMatchObject({ kind: 'within_cap', count: 1 });
      await decrementForRefund({ userId: USER, chainId: CHAIN, bucket: 'exit', day: g.day });
      await decrementForRefund({ userId: USER, chainId: CHAIN, bucket: 'general', day: g.day });
      expect((await old.query(`SELECT count FROM aa_sponsor_limits`)).rows).toEqual([{ count: 0 }]);
    } finally {
      state.db = saved;
      await old.close();
    }
  });

  it('migration first: the general bucket an older app writes keeps working, and exits count from 0 (the backfill above)', async () => {
    await pg.exec(`INSERT INTO aa_sponsor_limits (user_id, chain_id, day, count) VALUES ('${USER}', ${CHAIN}, (now() AT TIME ZONE 'UTC')::date, 3)`);
    expect(await today()).toEqual({ count: 3, exit_count: 0 });
    expect(await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'exit' })).toEqual({ kind: 'within_cap', count: 1, day: D });
    expect(await incrementOrReject({ userId: USER, chainId: CHAIN, bucket: 'general' })).toEqual({ kind: 'within_cap', count: 4, day: D });
  });
});
