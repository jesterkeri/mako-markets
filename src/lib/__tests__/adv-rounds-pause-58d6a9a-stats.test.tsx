// @vitest-environment jsdom
// Adversary on 58d6a9a. /stats has a "Rounds" section ("15-minute BTC/USD": Rounds played, Entries, Staked on rounds)
// on desktop and mobile. While paused, a page that shows Rounds content carries the pause notice (spec, owner 2026-12-04).
import { afterEach, describe, expect, it, vi } from 'vitest';
// Pinned paused, so flipping the switch to resume Rounds leaves this file green (adversary on 293ce45, spec 4: one switch).
vi.mock('@/lib/rounds-status', async (orig) => ({ ...(await orig<typeof import('@/lib/rounds-status')>()), ROUNDS_PAUSED: true }));
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock('@/lib/use-live-clock', () => ({ useLiveNowSec: () => 1_790_000_400 }));

import { StatsClient } from '@/app/stats/StatsClient';
import { ROUNDS_PAUSED, ROUNDS_PAUSED_TITLE } from '@/lib/rounds-status';
import type { StatsWire } from '@/lib/stats';

afterEach(cleanup);

describe('Rounds paused: /stats', () => {
  it('control: paused', () => expect(ROUNDS_PAUSED).toBe(true));

  it('the Rounds section on each layout carries the pause notice', async () => {
    const body: StatsWire = { indexed: null, indexedStatus: 'unavailable', gasFree: null, makoWallets: null, readAt: 1_790_000_200 };
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <StatsClient />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getAllByText('Rounds played').length).toBeGreaterThan(0));
    const sections = screen
      .getAllByRole('heading', { level: 2, name: 'Rounds' })
      .map((h) => h.closest('section'))
      .filter((s): s is HTMLElement => s !== null);
    expect(sections.length).toBe(2);
    for (const s of sections) expect(s.textContent).toContain(ROUNDS_PAUSED_TITLE);
  });
});
