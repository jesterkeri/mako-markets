// @vitest-environment jsdom
// Codex ROUNDS_PAUSE R2 F1: /rounds/[id] reached directly (a saved link, a notification) rendered an already-open round
// with its prediction form and no pause notice. While paused, the round page shows "Rounds isn't available for now."
// on desktop and mobile; a round booked before the pause stays enterable and claims stay (owner 2026-12-04).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import * as React from 'react';

const t = vi.hoisted(() => ({
  paused: true,
  round: null as unknown,
  stake: null as unknown,
  user: null as unknown,
}));

vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound'); } }));
vi.mock('@/components/MarketChart', () => ({ MarketChart: () => null }));
vi.mock('@/components/signin/SignInLink', () => ({ SignInLink: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
vi.mock('@/lib/use-user', () => ({ useUser: () => ({ user: t.user }), accountAddress: () => '0x00000000000000000000000000000000000000a1' }));
vi.mock('@/lib/use-live-clock', () => ({ useLiveNowSec: () => 1_000_000 }));
vi.mock('@/lib/use-round-tx', () => ({ useRoundTx: () => ({ tx: null }) }));
vi.mock('@/lib/hooks', () => ({ useUsdcBalance: () => ({ data: 50_000_000n, refetch: () => Promise.resolve() }) }));
vi.mock('@/lib/use-rounds', () => ({
  roundsContract: '0x00000000000000000000000000000000000000f0',
  useRound: () => ({ kind: 'ready', round: t.round, refetch: () => {} }),
  useRoundStake: () => t.stake,
  useCreatorFeeClaimed: () => null,
}));
vi.mock('@/lib/rounds-status', async (orig) => {
  const real = await orig<typeof import('@/lib/rounds-status')>();
  return {
    ...real,
    get ROUNDS_PAUSED() {
      return t.paused;
    },
  };
});

import { RoundClient } from '@/app/rounds/[id]/RoundClient';
import { ROUNDS_PAUSED_TITLE } from '@/lib/rounds-status';

const base = {
  id: 7n,
  creator: '0x0000000000000000000000000000000000000001',
  openTime: 999_000,
  status: 1,
  outcome: 0,
  refundReason: 0,
  anchorPrice: 0n,
  closePrice: 0n,
  upPool: 0n,
  downPool: 0n,
  upEntrants: 0,
  downEntrants: 0,
  protocolFee: 0n,
  creatorFee: 0n,
  distributable: 0n,
};
// Booked before the pause, open for entries for another 2 h.
const OPEN = { ...base, startTime: 1_000_000 + 7200 };
// Settled UP, the signed-in account staked 5 USDC on UP and has not claimed.
const SETTLED_WON = {
  ...base,
  startTime: 1_000_000 - 7200,
  status: 2,
  outcome: 1,
  anchorPrice: 100n * 10n ** 18n,
  closePrice: 101n * 10n ** 18n,
  upPool: 5_000_000n,
  downPool: 5_000_000n,
  upEntrants: 1,
  downEntrants: 1,
  distributable: 9_700_000n,
};
const USER = { kind: 'magic', email: 'a@example.com' };

const notices = (c: HTMLElement) => c.textContent!.split(ROUNDS_PAUSED_TITLE).length - 1;

afterEach(() => {
  cleanup();
  t.paused = true;
  t.user = null;
  t.stake = null;
});

describe('Rounds paused: a round page reached directly', () => {
  it('an open round shows the pause notice on desktop and on mobile', () => {
    t.round = OPEN;
    const { container } = render(<RoundClient id={7n} initialSide={null} />);
    expect(container.querySelector('.mk-desk')!.textContent).toContain(ROUNDS_PAUSED_TITLE);
    expect(container.querySelector('.mk-mob')!.textContent).toContain(ROUNDS_PAUSED_TITLE);
    expect(notices(container)).toBe(2);
  });

  it('a round booked before the pause can still be entered (owner choice): the prediction form stays', () => {
    t.round = OPEN;
    const { container } = render(<RoundClient id={7n} initialSide={null} />);
    expect(container.textContent).toMatch(/Predictions close in/);
  });

  it('a settled round shows the notice and still offers the claim', () => {
    t.round = SETTLED_WON;
    t.user = USER;
    t.stake = { stake: { side: 'up', amount: 5_000_000n }, claimed: false, refetch: () => {} };
    const { container } = render(<RoundClient id={7n} initialSide={null} />);
    expect(notices(container)).toBe(2);
    const claim = [...container.querySelectorAll('button')].filter((b) => /^Claim /.test(b.textContent ?? ''));
    expect(claim.length, 'a Claim button on each layout').toBeGreaterThan(0);
  });

  it('control: switched off (Rounds live), no pause notice', () => {
    t.paused = false;
    t.round = OPEN;
    const { container } = render(<RoundClient id={7n} initialSide={null} />);
    expect(notices(container)).toBe(0);
    expect(container.textContent).toMatch(/Predictions close in/);
  });
});
