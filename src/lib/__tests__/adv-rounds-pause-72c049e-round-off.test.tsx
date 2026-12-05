// @vitest-environment jsdom
// Adversary on 72c049e (Rounds paused, owner 2026-12-04): "The app tells people 'Rounds isn't available for now.' and
// invites nobody to join or book a round anywhere". /rounds/[id] on a build where the Rounds contract is not
// configured (use-rounds state 'off') shows the shared not_open panel, whose copy is "Rounds open soon" with a
// "Remind me" button. The pause overrides that copy only on Home, so this page still promises Rounds.
import { afterEach, describe, expect, it, vi } from 'vitest';
// Pinned paused, so flipping the switch to resume Rounds leaves this file green (adversary on 293ce45, spec 4: one switch).
vi.mock('@/lib/rounds-status', async (orig) => ({ ...(await orig<typeof import('@/lib/rounds-status')>()), ROUNDS_PAUSED: true }));
import { cleanup, render } from '@testing-library/react';
import * as React from 'react';

vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound'); } }));
vi.mock('@/components/MarketChart', () => ({ MarketChart: () => null }));
vi.mock('@/components/signin/SignInLink', () => ({ SignInLink: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
vi.mock('@/lib/use-user', () => ({ useUser: () => ({ user: null }), accountAddress: () => '0x0' }));
vi.mock('@/lib/use-live-clock', () => ({ useLiveNowSec: () => 1_000_000 }));
vi.mock('@/lib/use-round-tx', () => ({ useRoundTx: () => ({ tx: null }) }));
vi.mock('@/lib/hooks', () => ({ useUsdcBalance: () => ({ data: undefined, refetch: () => Promise.resolve() }) }));
vi.mock('@/lib/use-rounds', () => ({
  roundsContract: null,
  useRound: () => ({ kind: 'off' }),
  useRoundStake: () => null,
  useCreatorFeeClaimed: () => null,
}));

import { RoundClient } from '@/app/rounds/[id]/RoundClient';
import { ROUNDS_PAUSED } from '@/lib/rounds-status';

afterEach(cleanup);

describe('Rounds paused: /rounds/[id] with the contract not configured', () => {
  it('control: paused', () => expect(ROUNDS_PAUSED).toBe(true));

  it('does not say Rounds open soon or offer a reminder', () => {
    const { container } = render(<RoundClient id={7n} initialSide={null} />);
    expect(container.textContent).not.toMatch(/Rounds open soon/);
    expect(container.textContent).not.toMatch(/not live on Mako Market yet/);
    expect(container.textContent).not.toMatch(/Remind me/);
  });
});
