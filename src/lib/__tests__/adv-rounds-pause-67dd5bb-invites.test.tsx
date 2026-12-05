// @vitest-environment jsdom
// Adversary on 67dd5bb (Rounds paused, owner 2026-12-04). While paused no page may invite people to play Rounds or
// say Rounds are "coming soon". Each case is its own test so they fail apart.
import { afterEach, describe, expect, it, vi } from 'vitest';
// Pinned paused, so flipping the switch to resume Rounds leaves this file green (adversary on 293ce45, spec 4: one switch).
vi.mock('@/lib/rounds-status', async (orig) => ({ ...(await orig<typeof import('@/lib/rounds-status')>()), ROUNDS_PAUSED: true }));
import { cleanup, render } from '@testing-library/react';
import * as React from 'react';

vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('@/lib/use-user', () => ({ useUser: () => ({ user: null }), accountAddress: () => '0x0' }));
vi.mock('@/lib/use-live-clock', () => ({ useLiveNowSec: () => 1_000_000 }));
vi.mock('@/lib/use-rounds', () => ({
  roundsContract: '0x00000000000000000000000000000000000000f0',
  // One round still open for entries (starts in 2 h), the situation right after the pause.
  useRounds: () => ({
    kind: 'ready',
    rounds: [
      {
        id: 7n,
        creator: '0x0000000000000000000000000000000000000001',
        openTime: 999_000,
        startTime: 1_000_000 + 7200,
        status: 0,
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
      },
    ],
  }),
  useIsCreator: () => true,
}));

import { RoundsClient } from '@/app/rounds/RoundsClient';
import { SCOPES } from '@/lib/leaderboard/board-view';
import { ROUNDS_PAUSED } from '@/lib/rounds-status';

afterEach(cleanup);

describe('Rounds paused: no invitation', () => {
  it('control: paused', () => expect(ROUNDS_PAUSED).toBe(true));

  it('the Rounds page header does not tell people to predict', () => {
    const { container } = render(<RoundsClient />);
    expect(container.textContent).toContain("Rounds isn't available for now.");
    expect(container.textContent).not.toMatch(/Predict before a round starts/);
  });

  it('the leaderboard does not show a Rounds filter that says "coming soon"', () => {
    const rounds = SCOPES.find((s) => s.key === 'rounds');
    // Either gone, or not labelled as an upcoming feature.
    expect(rounds === undefined || rounds.comingSoon !== true).toBe(true);
  });
});
