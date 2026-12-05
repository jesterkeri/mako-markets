// @vitest-environment jsdom
// Adversary on 58d6a9a. While Rounds is paused (src/lib/rounds-status.ts) no page may say Rounds is "coming soon" or
// offer a reminder (owner 2026-12-04). Settings > Notifications still lists a "Round starting" row ("A round you
// follow or entered opens soon · coming soon") with a switch labelled "Round starting, coming soon".
import { afterEach, describe, expect, it, vi } from 'vitest';
// Pinned paused, so flipping the switch to resume Rounds leaves this file green (adversary on 293ce45, spec 4: one switch).
vi.mock('@/lib/rounds-status', async (orig) => ({ ...(await orig<typeof import('@/lib/rounds-status')>()), ROUNDS_PAUSED: true }));
import { cleanup, render } from '@testing-library/react';
import * as React from 'react';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock('wagmi', () => ({ useBlockNumber: () => ({ data: 67_100_000n }) }));
vi.mock('@/lib/use-user', () => ({
  useUser: () => ({
    user: { authed: true, authType: 'wallet', walletAddress: '0xcccccccccccccccccccccccccccccccccccccccc', displayName: null, avatarUrl: null, lastSignInAt: null },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  accountAddress: (u: { walletAddress: string }) => u.walletAddress,
}));
vi.mock('@/lib/use-theme', () => ({ useTheme: () => ({ theme: 'dark', preference: 'auto', setTheme: vi.fn(), setPreference: vi.fn() }) }));
vi.mock('@/components/PrivyAuth', () => ({ useEmbeddedActions: () => ({ logout: vi.fn(), exportKey: vi.fn() }) }));
vi.mock('@/components/profile/TotpEnrollmentModal', () => ({ TotpEnrollmentModal: () => null }));
vi.mock('@/components/profile/TotpDisableModal', () => ({ TotpDisableModal: () => null }));
vi.mock('@/components/profile/RegenerateRecoveryCodesModal', () => ({ RegenerateRecoveryCodesModal: () => null }));
vi.mock('@/components/shell/SignOutConfirm', () => ({ maskEmail: (e: string) => e }));
vi.mock('@/lib/sign-out-store', () => ({ openSignOut: vi.fn() }));
vi.mock('@/lib/use-sign-out', () => ({ useSignOut: () => ({ signOutEverywhere: vi.fn(), busy: false, error: null }) }));
vi.mock('@/components/signin/SignInLink', () => ({ SignInLink: ({ children }: { children: React.ReactNode }) => <a href="/signin">{children}</a> }));

import { SettingsClient } from '@/app/settings/SettingsClient';
import { ROUNDS_PAUSED } from '@/lib/rounds-status';

afterEach(cleanup);

describe('Rounds paused: Settings', () => {
  it('control: paused', () => expect(ROUNDS_PAUSED).toBe(true));

  it('does not list a Rounds reminder switch or call Rounds "coming soon"', () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ prefs: { kinds: { claim: true, result: true, reply: true, closing: false, round_start: false, price: false } } }), { status: 200 })) as typeof fetch;
    const { container } = render(<SettingsClient />);
    const text = container.textContent ?? '';
    expect(text).not.toMatch(/round[^]{0,80}coming soon/i);
    const roundSwitches = [...container.querySelectorAll('[role="switch"]')].filter((el) => /round/i.test(el.getAttribute('aria-label') ?? ''));
    expect(roundSwitches.map((el) => el.getAttribute('aria-label'))).toEqual([]);
  });
});
