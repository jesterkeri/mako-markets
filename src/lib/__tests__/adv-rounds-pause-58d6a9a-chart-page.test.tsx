// @vitest-environment jsdom
// Adversary on 58d6a9a. "Any page that shows Rounds content, including a single round reached directly by a saved link
// or a notification, carries that notice." /rounds/[id]/chart is a Rounds page (title "BTC up or down?", back link
// "ROUND #7", a link from the round page) and renders no pause notice.
import { afterEach, describe, expect, it, vi } from 'vitest';
// Pinned paused, so flipping the switch to resume Rounds leaves this file green (adversary on 293ce45, spec 4: one switch).
vi.mock('@/lib/rounds-status', async (orig) => ({ ...(await orig<typeof import('@/lib/rounds-status')>()), ROUNDS_PAUSED: true }));
import { cleanup, render } from '@testing-library/react';
import * as React from 'react';

vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound'); } }));
vi.mock('@/components/MarketChart', () => ({ MarketChart: () => null }));

import RoundChartPage from '@/app/rounds/[id]/chart/page';
import { ROUNDS_PAUSED, ROUNDS_PAUSED_TITLE } from '@/lib/rounds-status';

afterEach(cleanup);

describe('Rounds paused: a round chart reached directly', () => {
  it('control: paused', () => expect(ROUNDS_PAUSED).toBe(true));

  it('carries the pause notice', async () => {
    const ui = await RoundChartPage({ params: Promise.resolve({ id: '7' }) });
    const { container } = render(ui);
    expect(container.textContent).toMatch(/ROUND #7/);
    expect(container.textContent).toContain(ROUNDS_PAUSED_TITLE);
  });
});
