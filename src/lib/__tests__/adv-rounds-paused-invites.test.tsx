// @vitest-environment jsdom
// Rounds is paused (src/lib/rounds-status.ts, owner 2026-12-04): no page, empty state or button may still send people
// to Rounds as somewhere to play, or say Rounds are coming "soon". Each case is its own test so they fail apart.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import * as React from 'react';

vi.mock('next/link', () => ({ default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => <a href={href} {...rest}>{children}</a> }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/x', useSearchParams: () => new URLSearchParams() }));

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
    // Source check: rendering the 404 page needs the wagmi provider tree. Both the desktop and the phone layout carry
    // a yellow primary "Go to Rounds" button.
    const src = await import('node:fs').then((fs) => fs.readFileSync('src/app/not-found.tsx', 'utf8'));
    expect(src).not.toMatch(/Go to Rounds/);
  });

  it('the News page does not promise "Rounds open soon"', async () => {
    const src = await import('node:fs').then((fs) => fs.readFileSync('src/app/news/NewsClient.tsx', 'utf8'));
    expect(src).not.toMatch(/Rounds open soon/);
  });
});
