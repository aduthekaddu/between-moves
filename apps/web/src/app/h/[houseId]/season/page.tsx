import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { z } from 'zod';
import { AppMasthead } from '../../../_components/app-masthead';
import { getConfig } from '../../../../config';
import { getNightHostCandidates } from '../../../../modules/nights/lifecycle';
import { getHouseHome } from '../../../../server/house-home';
import { getHouseSeason, getLastClosedSeason } from '../../../../server/seasons';
import { getScheduledNights } from '../../../../server/nights';
import { readStandingRows } from '../../../../modules/seasons/standings';
import { houseLocalDate } from '@between-moves/domain';
import { SeasonView } from './season-view';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Season | Between Moves',
  robots: { index: false, follow: false },
};

const houseIdSchema = z.uuid();

interface SeasonPageProps {
  readonly params: Promise<{ readonly houseId: string }>;
}

/**
 * Render the House Season page, including frozen standings for a closing Season or the last
 * closed Season when none is underway, and [BM-049] a link to that Season's Closing Book once
 * the next Season is active.
 * Show the not-found page when the House id is not a UUID or the House is unavailable; other
 * read failures propagate.
 */
export default async function SeasonPage({ params }: SeasonPageProps) {
  const { houseId } = await params;
  if (!houseIdSchema.safeParse(houseId).success) notFound();
  const requestHeaders = await headers();
  const url = new URL(`/h/${encodeURIComponent(houseId)}/season`, getConfig().appOrigin);
  const request = new Request(url, { headers: requestHeaders });
  const home = (await getHouseHome(request, houseId)) ?? notFound();
  const [season, lastClosed, nights, hostCandidates] = await Promise.all([
    getHouseSeason(request, houseId),
    getLastClosedSeason(request, houseId),
    getScheduledNights(request, houseId),
    home.membershipRole === 'member' ? [] : getNightHostCandidates(request, houseId),
  ]);
  const standings =
    season?.state === 'active' ? await readStandingRows(request, houseId, season.seasonId) : [];
  return (
    <div className="season-shell">
      <AppMasthead houseId={houseId} houseName={home.name} current="season" />
      <main className="season-main">
        <SeasonView
          houseId={houseId}
          membershipRole={home.membershipRole}
          nights={nights}
          hostCandidates={hostCandidates}
          season={season}
          lastClosed={lastClosed}
          timeZone={home.timeZone}
          today={houseLocalDate(new Date(), home.timeZone)}
          standings={standings}
        />
      </main>
    </div>
  );
}
