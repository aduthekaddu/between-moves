import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => ({
  getHouseHome: vi.fn(),
  getHouseSeason: vi.fn(),
  getLastClosedSeason: vi.fn(),
  getScheduledNights: vi.fn(),
  getNightHostCandidates: vi.fn(),
  readStandingRows: vi.fn(),
}));

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('../../../../config', () => ({
  getConfig: () => ({ appOrigin: 'https://between-moves.test' }),
}));
vi.mock('../../../../server/house-home', () => ({ getHouseHome: reads.getHouseHome }));
vi.mock('../../../../server/seasons', () => ({
  getHouseSeason: reads.getHouseSeason,
  getLastClosedSeason: reads.getLastClosedSeason,
}));
vi.mock('../../../../server/nights', () => ({ getScheduledNights: reads.getScheduledNights }));
vi.mock('../../../../modules/nights/lifecycle', () => ({
  getNightHostCandidates: reads.getNightHostCandidates,
}));
vi.mock('../../../../modules/seasons/standings', () => ({
  readStandingRows: reads.readStandingRows,
}));
vi.mock('../../../_components/app-masthead', () => ({ AppMasthead: () => null }));
vi.mock('./season-view', () => ({
  SeasonView: (props: Record<string, unknown>) => <pre>{JSON.stringify(props)}</pre>,
}));

import SeasonPage from './page';

const houseId = '01941f29-7c00-7000-8000-000000000a01';
const seasonId = '01941f29-7c00-7000-8000-000000000a02';

function render(id: string): Promise<unknown> {
  return SeasonPage({ params: Promise.resolve({ houseId: id }) });
}

function renderedProps(element: unknown): Record<string, unknown> {
  const markup = renderToStaticMarkup(element as React.ReactElement);
  const json = /<pre>(.*)<\/pre>/s.exec(markup)?.[1] ?? '';
  return JSON.parse(json.replaceAll('&quot;', '"')) as Record<string, unknown>;
}

function home(membershipRole: 'owner' | 'member') {
  return { name: 'Corner House', membershipRole, timeZone: 'UTC' };
}

beforeEach(() => {
  for (const read of Object.values(reads)) read.mockReset();
  reads.getHouseSeason.mockResolvedValue(null);
  reads.getLastClosedSeason.mockResolvedValue(null);
  reads.getScheduledNights.mockResolvedValue([]);
  reads.getNightHostCandidates.mockResolvedValue([]);
  reads.readStandingRows.mockResolvedValue([]);
});

describe('season page', () => {
  it.each(['not-a-uuid', '123', 'g'.repeat(36)])(
    'shows the not-found page for House id %s without reading anything',
    async (id) => {
      await expect(render(id)).rejects.toMatchObject({ digest: expect.stringContaining('404') });
      for (const read of Object.values(reads)) expect(read).not.toHaveBeenCalled();
    },
  );

  it('shows the not-found page when the House home is unavailable, before any other read', async () => {
    reads.getHouseHome.mockResolvedValue(null);
    await expect(render(houseId)).rejects.toMatchObject({ digest: expect.stringContaining('404') });
    expect(reads.getHouseSeason).not.toHaveBeenCalled();
    expect(reads.getLastClosedSeason).not.toHaveBeenCalled();
    expect(reads.getScheduledNights).not.toHaveBeenCalled();
    expect(reads.getNightHostCandidates).not.toHaveBeenCalled();
  });

  it('starts the independent reads together once the House home is known', async () => {
    reads.getHouseHome.mockResolvedValue(home('owner'));
    const pending: Array<() => void> = [];
    for (const read of [
      reads.getHouseSeason,
      reads.getLastClosedSeason,
      reads.getScheduledNights,
      reads.getNightHostCandidates,
    ]) {
      read.mockImplementation(
        () =>
          new Promise((resolve) =>
            pending.push(() => resolve(read === reads.getScheduledNights ? [] : null)),
          ),
      );
    }

    const page = render(houseId);
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    for (const settle of pending) settle();
    await page;
  });

  it('hands the reads to the season view unchanged and reads standings only for an active Season', async () => {
    reads.getHouseHome.mockResolvedValue(home('owner'));
    const season = { seasonId, state: 'active' };
    const nights = [{ nightId: 'n1' }];
    const hostCandidates = [{ userId: 'u1' }];
    const standings = [{ userId: 'u1', points: 3 }];
    reads.getHouseSeason.mockResolvedValue(season);
    reads.getScheduledNights.mockResolvedValue(nights);
    reads.getNightHostCandidates.mockResolvedValue(hostCandidates);
    reads.readStandingRows.mockResolvedValue(standings);

    const props = renderedProps(await render(houseId));

    expect(props).toMatchObject({
      houseId,
      membershipRole: 'owner',
      nights,
      hostCandidates,
      season,
      lastClosed: null,
      timeZone: 'UTC',
      standings,
    });
    expect(reads.readStandingRows).toHaveBeenCalledWith(expect.any(Request), houseId, seasonId);
  });

  it('skips host candidates for a plain member and standings when no Season is active', async () => {
    reads.getHouseHome.mockResolvedValue(home('member'));
    reads.getHouseSeason.mockResolvedValue({ seasonId, state: 'closing' });

    const props = renderedProps(await render(houseId));

    expect(props).toMatchObject({ hostCandidates: [], standings: [] });
    expect(reads.getNightHostCandidates).not.toHaveBeenCalled();
    expect(reads.readStandingRows).not.toHaveBeenCalled();
  });

  it('lets a read failure propagate', async () => {
    reads.getHouseHome.mockResolvedValue(home('owner'));
    reads.getScheduledNights.mockRejectedValue(new Error('database down'));
    await expect(render(houseId)).rejects.toThrow('database down');
  });
});
