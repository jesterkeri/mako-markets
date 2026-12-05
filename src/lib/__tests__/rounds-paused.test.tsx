// @vitest-environment jsdom
// Rounds is paused (src/lib/rounds-status.ts): the notice shows, the schedule form is gone, the tour says so.

import { describe, expect, it, vi } from 'vitest';
// Pinned paused, so flipping the switch to resume Rounds leaves this file green (adversary on 293ce45, spec 4: one switch).
vi.mock('@/lib/rounds-status', async (orig) => ({ ...(await orig<typeof import('@/lib/rounds-status')>()), ROUNDS_PAUSED: true }));
import { render, screen } from '@testing-library/react';

vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('@/lib/use-user', () => ({ useUser: () => ({ user: null }), accountAddress: () => '0x0' }));
vi.mock('@/lib/use-rounds', () => ({
  roundsContract: '0x00000000000000000000000000000000000000f0',
  useRounds: () => ({ kind: 'ready', rounds: [] }),
  useIsCreator: () => true,
}));
vi.mock('@/lib/use-live-clock', () => ({ useLiveNowSec: () => 1_000_000 }));
vi.mock('@/lib/use-round-tx', () => ({ useRoundTx: () => ({ tx: null }) }));
vi.mock('@/components/signin/SignInLink', () => ({ SignInLink: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));

import { RoundsClient } from '@/app/rounds/RoundsClient';
import { ScheduleClient } from '@/app/rounds/new/ScheduleClient';
import { ROUNDS_PAUSED } from '@/lib/rounds-status';
import { TOUR_STEPS } from '@/lib/tour';

describe('Rounds paused', () => {
  it('is on', () => expect(ROUNDS_PAUSED).toBe(true));

  it('/rounds shows the notice with a link to Me and no schedule button', () => {
    render(<RoundsClient />);
    expect(screen.getAllByText("Rounds isn't available for now.").length).toBeGreaterThan(0);
    expect(screen.getAllByText('Go to Me')[0].closest('a')?.getAttribute('href')).toBe('/me');
    expect(screen.queryByText('Schedule a round')).toBeNull();
    expect(screen.queryByText('No round is open for predictions right now')).toBeNull();
  });

  it('/rounds/new shows the notice instead of the form', () => {
    render(<ScheduleClient />);
    expect(screen.getAllByText("Rounds isn't available for now.").length).toBeGreaterThan(0);
    expect(screen.queryByText('Sign in to schedule')).toBeNull();
  });

  it('the tour no longer calls Rounds live', () => {
    const step = TOUR_STEPS.find((s) => s.name === 'Rounds')!;
    expect(step.facts).toContainEqual(['STATUS', 'PAUSED']);
    expect(step.body).toContain("isn't available");
    expect(TOUR_STEPS[0].body).not.toMatch(/rounds/i);
  });
});
