// ----------------------------------------------------------------------------
// The sponsor allowance under real concurrency (Codex SPONSOR_MX R1, "Later": real concurrent database operations).
// PGlite runs one statement at a time, so the PGlite bucket tests cannot show two increments racing. Here the code under
// test runs on a postgres-js pool of 10 connections against a throwaway PostgreSQL 16 with every migration applied
// (harness.ts), and many increments and refunds are in flight at once. Every case reads the row back from a separate
// connection. Without PG_TEST_URL every case skips (CI's pg-timing job sets it and PG_TEST_REQUIRED).
// ----------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';

import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '@/db/schema';

import { SPONSOR_CAP_PER_USER_PER_DAY, SPONSOR_EXIT_CAP_PER_USER_PER_DAY } from '../aa-constants';
import { decrementForRefund, incrementOrReject } from '../aa-sponsor-limits';
import { openHarness, pgTestUrl, type Harness, type Sql } from './harness';

const URL_ = pgTestUrl();
const CHAIN = 10143;

const h = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/db/client', () => ({
  get db() {
    return h.db;
  },
}));


let H: Harness;
let pool: Sql;
let userId = '';

const row = async () => (await H.observer`SELECT count, exit_count FROM aa_sponsor_limits WHERE user_id = ${userId}::uuid AND chain_id = ${CHAIN}`)[0] as { count: number; exit_count: number } | undefined;
const within = (rs: { kind: string }[]) => rs.filter((r) => r.kind === 'within_cap').length;

describe.skipIf(!URL_)('sponsor allowance under concurrent requests (real PostgreSQL)', () => {
  beforeAll(async () => {
    H = await openHarness(URL_!);
    pool = postgres(URL_!, { max: 10, prepare: false, onnotice: () => {} });
    h.db = drizzle(pool, { schema });
    // Ten live connections before any case, so the requests below really run side by side.
    const pids = await Promise.all(Array.from({ length: 10 }, () => pool.begin(async (tx) => { const r = await tx`SELECT pg_backend_pid() AS pid, pg_sleep(0.05)`; return Number(r[0].pid); })));
    expect(new Set(pids).size).toBe(10);
  });

  afterAll(async () => {
    await pool?.end();
    await H?.close();
  });

  beforeEach(async () => {
    userId = (await H.observer`INSERT INTO users (email, magic_eoa, auth_type) VALUES (${`${randomUUID()}@example.test`}, ${`0x${randomUUID().replace(/-/g, '').padEnd(40, '0')}`}, 'magic') RETURNING id`)[0].id as string;
  });

  it('40 exits at once: exactly the exit allowance is within cap, and the general count does not move', async () => {
    const rs = await Promise.all(Array.from({ length: 40 }, () => incrementOrReject({ userId, chainId: CHAIN, bucket: 'exit' })));
    expect(within(rs)).toBe(SPONSOR_EXIT_CAP_PER_USER_PER_DAY);
    expect(new Set(rs.map((r) => r.count)).size, 'every request saw its own count').toBe(40);
    expect(await row()).toEqual({ count: 0, exit_count: 40 });
  });

  it('60 general and 20 exits interleaved: each bucket admits exactly its own cap', async () => {
    const kinds = Array.from({ length: 80 }, (_, i) => (i % 4 === 3 ? 'exit' : 'general') as 'exit' | 'general');
    const rs = await Promise.all(kinds.map((bucket) => incrementOrReject({ userId, chainId: CHAIN, bucket }).then((r) => ({ ...r, bucket }))));
    expect(within(rs.filter((r) => r.bucket === 'general'))).toBe(SPONSOR_CAP_PER_USER_PER_DAY);
    expect(within(rs.filter((r) => r.bucket === 'exit'))).toBe(SPONSOR_EXIT_CAP_PER_USER_PER_DAY);
    expect(await row()).toEqual({ count: 60, exit_count: 20 });
  });

  it('increments and refunds racing: no update is lost, each refund goes to its own bucket, nothing goes below zero', async () => {
    const first = await Promise.all(Array.from({ length: 10 }, () => incrementOrReject({ userId, chainId: CHAIN, bucket: 'exit' })));
    const day = first[0].day;
    await Promise.all([
      ...Array.from({ length: 10 }, () => decrementForRefund({ userId, chainId: CHAIN, bucket: 'exit', day })),
      ...Array.from({ length: 7 }, () => incrementOrReject({ userId, chainId: CHAIN, bucket: 'exit' })),
      ...Array.from({ length: 5 }, () => incrementOrReject({ userId, chainId: CHAIN })),
      ...Array.from({ length: 2 }, () => decrementForRefund({ userId, chainId: CHAIN, day })),
    ]);
    // Exit: 10 + 7 - 10 = 7. General: refunds may land before the increments (floored at 0), so 3 to 5.
    const r = await row();
    expect(r?.exit_count).toBe(7);
    expect(r?.count).toBeGreaterThanOrEqual(3);
    expect(r?.count).toBeLessThanOrEqual(5);
    // More refunds than counts, all at once: floored at zero, the CHECK constraints hold.
    await Promise.all(Array.from({ length: 30 }, () => decrementForRefund({ userId, chainId: CHAIN, bucket: 'exit', day })));
    expect((await row())?.exit_count).toBe(0);
  });

  it('refunds naming another day touch nothing, even under concurrent increments', async () => {
    const first = await incrementOrReject({ userId, chainId: CHAIN, bucket: 'exit' });
    const yesterday = new Date(Date.parse(`${first.day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    await Promise.all([
      ...Array.from({ length: 10 }, () => decrementForRefund({ userId, chainId: CHAIN, bucket: 'exit', day: yesterday })),
      ...Array.from({ length: 10 }, () => decrementForRefund({ userId, chainId: CHAIN, day: yesterday })),
      ...Array.from({ length: 3 }, () => incrementOrReject({ userId, chainId: CHAIN, bucket: 'exit' })),
    ]);
    expect(await row()).toEqual({ count: 0, exit_count: 4 });
  });
});
