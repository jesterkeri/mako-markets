// @vitest-environment jsdom
// The resume control for the pages adversary on 58d6a9a gated: with ROUNDS_PAUSED false (Rounds live again) the 404 page
// offers Rounds as before, Settings lists the Round starting row, and a round's chart carries no pause notice.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import * as React from 'react';

vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound'); }, usePathname: () => '/pools/999' }));
vi.mock('@/components/MarketChart', () => ({ MarketChart: () => null }));
vi.mock('@/components/shell/PhoneDetailChrome', () => ({ PhoneDetailChrome: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@/components/StillInTheWater', () => ({ StillInTheWaterDesktop: () => null, StillInTheWaterMobile: () => null }));
vi.mock('@/components/Mascot', () => ({ Mascot: () => null }));
vi.mock('@/lib/rounds-status', async (orig) => ({ ...(await orig<typeof import('@/lib/rounds-status')>()), ROUNDS_PAUSED: false }));

import NotFound from '@/app/not-found';
import RoundChartPage from '@/app/rounds/[id]/chart/page';
import { NOTIFICATION_ROWS } from '@/app/settings/notification-prefs';
import { ROUNDS_PAUSED, ROUNDS_PAUSED_TITLE } from '@/lib/rounds-status';

afterEach(cleanup);

describe('Rounds live again: the pages the pause changed come back', () => {
  it('control: switched off', () => expect(ROUNDS_PAUSED).toBe(false));

  it('the 404 page offers Rounds on desktop and mobile', () => {
    const { container } = render(<NotFound />);
    const rounds = [...container.querySelectorAll('a')].filter((a) => a.getAttribute('href') === '/rounds');
    expect(rounds.map((a) => a.textContent)).toEqual(['Go to Rounds →', 'Go to Rounds']);
  });

  it('Settings lists the Round starting row', () => {
    expect(NOTIFICATION_ROWS.map((r) => r.kind)).toContain('round_start');
  });

  it("a round's chart carries no pause notice", async () => {
    const { container } = render(await RoundChartPage({ params: Promise.resolve({ id: '7' }) }));
    expect(container.textContent).toMatch(/ROUND #7/);
    expect(container.textContent).not.toContain(ROUNDS_PAUSED_TITLE);
  });
});
