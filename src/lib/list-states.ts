// Copy for the shared empty and error states (16a) of the three main lists. Lifted from the design, corrected
// where the design promises something the product does not do today (the contract wins):
//  - Rounds do not "run every few minutes": one exists only when a creator schedules it.
//  - Test USDC comes from Circle's faucet (a link out), not from Mako, so no amount is promised.
//  - Reminders need notifications, which are not built yet: "Remind me" shows as coming soon.

import type { MascotMotion, MascotPose } from '@/components/Mascot';
import { ROUNDS_PAUSED, ROUNDS_PAUSED_BODY, ROUNDS_PAUSED_TITLE } from '@/lib/rounds-status';

export type ListKind = 'rounds' | 'pools' | 'me';

export type ListAction =
  | { label: string; href: string; external?: boolean }
  | { label: string; retry: true }
  | { label: string; comingSoon: true };

export type ListStateCopy = {
  title: string;
  body: string;
  pose: MascotPose;
  motion: MascotMotion;
  primary: ListAction;
  secondary: ListAction;
  footer?: string;
};

export const CIRCLE_FAUCET_URL = 'https://faucet.circle.com/';
/// The network to choose in Circle's faucet, spelled as its menu spells it. The faucet opens on another network (testers
/// kept its default, Arc, 2026-10-09) and its link cannot preselect one, so every line that sends someone there names it.
export const FAUCET_NETWORK = 'Monad Testnet';

const EMPTY: Record<ListKind, ListStateCopy> = {
  rounds: {
    title: 'No rounds scheduled right now',
    body: 'A round opens for entries the moment the house schedules it, 10 minutes to 7 days ahead.',
    pose: 'mako-sleeping',
    motion: 'breathe',
    primary: { label: 'Browse pools', href: '/pools' },
    secondary: { label: 'Remind me', comingSoon: true },
  },
  pools: {
    title: 'No pools open right now',
    body: 'Pools open when a creator makes one.',
    pose: '16-search-magnifying-glass',
    motion: 'pan',
    // While Rounds is paused nothing points people at it (owner 2026-12-04).
    primary: ROUNDS_PAUSED ? { label: 'Create pool market', href: '/pools/new' } : { label: 'Go to Rounds', href: '/rounds' },
    secondary: ROUNDS_PAUSED ? { label: 'Go home', href: '/' } : { label: 'Create pool market', href: '/pools/new' },
  },
  me: {
    title: 'No bets yet',
    body: `Your rounds and pools show up here, with anything you can claim. Start with test USDC from Circle’s faucet: choose ${FAUCET_NETWORK}.`,
    pose: '12-faucet',
    motion: 'bob',
    primary: { label: 'Get test USDC', href: CIRCLE_FAUCET_URL, external: true },
    secondary: ROUNDS_PAUSED ? { label: 'Browse pools', href: '/pools' } : { label: 'Go to Rounds', href: '/rounds' },
  },
};

/// Rounds before the Rounds contract is live: nothing can be scheduled yet, so the empty copy above (which says a
/// creator can schedule one) would promise something the product cannot do today.
/// Paused (src/lib/rounds-status.ts): every page that shows this panel says so, and the lone button goes to Me, where
/// anything owed is claimed (adversary on 72c049e: /rounds/[id] still said "Rounds open soon").
const ROUNDS_NOT_OPEN: ListStateCopy = ROUNDS_PAUSED
  ? { title: ROUNDS_PAUSED_TITLE, body: ROUNDS_PAUSED_BODY, pose: 'mako-sleeping', motion: 'breathe', primary: { label: 'Go to Me', href: '/me' }, secondary: { label: 'Browse pools', href: '/pools' } }
  : {
      title: 'Rounds open soon',
      body: 'Rounds are not live on Mako Market yet. Pools are open now.',
      pose: 'mako-sleeping',
      motion: 'breathe',
      primary: { label: 'Browse pools', href: '/pools' },
      secondary: { label: 'Remind me', comingSoon: true },
    };

const ERROR_BODY: Record<ListKind, [string, string]> = {
  rounds: ['Can’t load rounds right now', 'Mako Market couldn’t reach Monad. Your bets are safe on-chain and nothing was lost.'],
  pools: ['Can’t load pools right now', 'Mako Market couldn’t reach Monad. Your bets are safe on-chain and nothing was lost.'],
  me: ['Can’t load your positions', 'Your balance and winnings are safe on-chain. Mako Market just couldn’t read them right now.'],
};

/// The empty or error copy for a list, or the Rounds page before rounds exist (`not_open`). `explorerHref` is the
/// account's explorer page, offered on Me's error.
export function listStateCopy(kind: ListKind, state: 'empty' | 'error' | 'not_open', explorerHref?: string): ListStateCopy {
  if (state === 'not_open') return ROUNDS_NOT_OPEN;
  if (state === 'empty') return EMPTY[kind];
  const [title, body] = ERROR_BODY[kind];
  return {
    title,
    body,
    pose: '20-error-cable',
    motion: 'glitch',
    primary: { label: 'Try again', retry: true },
    secondary:
      kind === 'me' && explorerHref
        ? { label: 'View on explorer', href: explorerHref, external: true }
        : { label: 'Go home', href: '/' },
    footer: 'Error code hidden. If this keeps happening, check your connection.',
  };
}
