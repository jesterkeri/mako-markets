import Link from 'next/link';

import { ROUNDS_PAUSED_BODY, ROUNDS_PAUSED_TITLE } from '@/lib/rounds-status';

/// The notice shown while Rounds is paused (src/lib/rounds-status.ts): on /rounds above the list, and on /rounds/new
/// in place of the schedule form.
export function RoundsPausedNotice() {
  return (
    <div role="status" style={{ padding: '16px 18px', borderRadius: 14, background: 'var(--raise)', boxShadow: 'var(--edge)', marginBottom: 20 }}>
      <div style={{ fontFamily: 'var(--mako-font-display)', fontWeight: 800, fontSize: 20, lineHeight: 1.15 }}>{ROUNDS_PAUSED_TITLE}</div>
      <div style={{ fontSize: 14, color: 'var(--dim)', marginTop: 6, lineHeight: 1.5 }}>
        {ROUNDS_PAUSED_BODY}{' '}
        <Link href="/me" style={{ color: 'var(--mako-canvas-fg)', fontWeight: 700 }}>
          Go to Me
        </Link>
      </div>
    </div>
  );
}
