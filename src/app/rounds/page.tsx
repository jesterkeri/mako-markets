import type { Metadata } from 'next';

import { RoundsClient } from './RoundsClient';

export const metadata: Metadata = { title: 'Rounds · Mako Market Beta' };

/// /rounds: the first tab. While Rounds is paused (src/lib/rounds-status.ts) a notice sits above the list, and rounds
/// already open or finished stay listed. `?results=all` lists every result, not only the latest few.
export default async function RoundsPage({ searchParams }: { searchParams: Promise<{ results?: string | string[] }> }) {
  const { results } = await searchParams;
  return <RoundsClient allResults={results === 'all'} />;
}
