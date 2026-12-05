// @vitest-environment jsdom
// Rounds is paused (src/lib/rounds-status.ts, owner 2026-12-04): nothing may still advertise 15-minute BTC rounds as
// something people can play. The sign-in dialog's brand panel picks its line by ROUNDS_ADDRESS (configured in
// production), so it must not say rounds are part of the product while paused.
import { afterEach, describe, expect, it, vi } from 'vitest';
// Pinned paused, so flipping the switch to resume Rounds leaves this file green (adversary on 293ce45, spec 4: one switch).
vi.mock('@/lib/rounds-status', async (orig) => ({ ...(await orig<typeof import('@/lib/rounds-status')>()), ROUNDS_PAUSED: true }));
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/pools',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: undefined, isConnected: false }),
  useDisconnect: () => ({ disconnect: vi.fn() }),
  useSignMessage: () => ({ signMessageAsync: vi.fn() }),
}));
vi.mock('@rainbow-me/rainbowkit', () => ({ useConnectModal: () => ({ openConnectModal: vi.fn() }) }));
vi.mock('@/components/signin/PrivyEmailBridge', () => ({ PrivyEmailBridge: () => null }));
vi.mock('@/components/PrivyAuth', () => ({ PRIVY_APP_ID: '' }));
vi.mock('@/lib/hooks', () => ({ useMarkets: () => ({ markets: [] }) }));
// Production has the reviewed Rounds address configured: the same state the live site is in.
vi.mock('@/lib/contract', async (orig) => ({ ...(await orig<typeof import('@/lib/contract')>()), ROUNDS_ADDRESS: '0x9dC0e0b9E8F1905740D8B98E90fe07288dcC2921' }));

import { SignInDialog } from '@/components/signin/SignInDialog';
import { closeSignIn, openSignIn } from '@/lib/sign-in-store';
import { ROUNDS_PAUSED } from '@/lib/rounds-status';

afterEach(() => {
  cleanup();
  act(() => closeSignIn());
});

describe('sign-in dialog while Rounds is paused', () => {
  it('does not advertise 15-minute BTC rounds as live', () => {
    expect(ROUNDS_PAUSED).toBe(true);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SignInDialog />
      </QueryClientProvider>,
    );
    act(() => openSignIn());
    // Control: the brand panel is on screen.
    expect(screen.getAllByText('Bet in', { exact: false }).length).toBeGreaterThan(0);
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/15-minute BTC rounds and YES\/NO pools/);
    expect(text).not.toMatch(/15-minute BTC rounds/i);
  });
});
