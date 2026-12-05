// @vitest-environment jsdom
// Rounds is paused (src/lib/rounds-status.ts, owner 2026-12-04): no page, empty state or button may still send people
// to Rounds as somewhere to play, or say Rounds are coming "soon". Each case is its own test so they fail apart.
import { afterEach, describe, expect, it, vi } from 'vitest';
// Pinned paused, so flipping the switch to resume Rounds leaves this file green (adversary on 293ce45, spec 4: one switch).
vi.mock('@/lib/rounds-status', async (orig) => ({ ...(await orig<typeof import('@/lib/rounds-status')>()), ROUNDS_PAUSED: true }));
import { cleanup, render } from '@testing-library/react';
import * as React from 'react';

vi.mock('next/link', () => ({ default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => <a href={href} {...rest}>{children}</a> }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/x', useSearchParams: () => new URLSearchParams() }));

vi.mock('@/components/shell/PhoneDetailChrome', () => ({ PhoneDetailChrome: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@/components/StillInTheWater', () => ({ StillInTheWaterDesktop: () => null, StillInTheWaterMobile: () => null }));
vi.mock('@/components/Mascot', () => ({ Mascot: () => null }));

import NotFound from '@/app/not-found';
import { listStateCopy } from '@/lib/list-states';
import { ROUNDS_PAUSED } from '@/lib/rounds-status';

afterEach(cleanup);

const label = (a: { label: string }) => a.label;

describe('Rounds paused: nothing invites people to play Rounds', () => {
  it('control: paused', () => expect(ROUNDS_PAUSED).toBe(true));

  it('the empty Pools list does not offer "Go to Rounds"', () => {
    const c = listStateCopy('pools', 'empty');
    expect([label(c.primary), label(c.secondary)]).not.toContain('Go to Rounds');
  });

  it('the empty Me page does not offer "Go to Rounds"', () => {
    const c = listStateCopy('me', 'empty');
    expect([label(c.primary), label(c.secondary)]).not.toContain('Go to Rounds');
  });

  it('the 404 page does not send people to Rounds as its main action', async () => {
    // Rendered while paused (it was a source check, which a live-again branch in the same file must fail; adversary on
    // 58d6a9a: on resume the page offers Rounds again). Both layouts carried a yellow primary "Go to Rounds" button.
    const { container } = render(<NotFound />);
    expect(container.textContent).not.toMatch(/Go to Rounds/);
    expect([...container.querySelectorAll('a')].map((a) => a.getAttribute('href'))).not.toContain('/rounds');
  });

  it('the News page does not promise "Rounds open soon"', async () => {
    const src = await import('node:fs').then((fs) => fs.readFileSync('src/app/news/NewsClient.tsx', 'utf8'));
    expect(src).not.toMatch(/Rounds open soon/);
  });
});
