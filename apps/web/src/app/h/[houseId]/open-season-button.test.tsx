// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenSeasonButton } from './open-season-button';
import { seasonOpeningFor } from './season/season-opening';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const houseId = '01941f29-7c00-7000-8000-000000000201';
const seasonId = '01941f29-7c00-7000-8000-000000000703';
const refusal =
  'The first Night has already started. Choose a start date of 5 September 2026 or later.';
let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  refresh.mockReset();
  fetchMock = vi.fn(async (url: string) => {
    if (url.endsWith('/seasons')) return Response.json({ seasonId, state: 'draft' });
    if (url.endsWith('/charter')) return Response.json({ seasonId, version: 1 });
    return Response.json(
      { detail: 'Charter details are invalid.', errors: { _form: [refusal] } },
      { status: 422 },
    );
  });
  vi.stubGlobal('fetch', fetchMock);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('OpenSeasonButton', () => {
  it('[BM-019] opens from House-local midnight today and sends a refused Owner to pick the named date', async () => {
    const { initial, progress } = seasonOpeningFor(null, '2026-09-04');
    await act(async () =>
      root.render(
        <OpenSeasonButton
          houseId={houseId}
          timeZone="Pacific/Pago_Pago"
          opening={initial}
          progress={progress}
          primary
        />,
      ),
    );

    await act(async () => container.querySelector('button')?.click());

    expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
      startsAt: '2026-09-04T11:00:00.000Z',
    });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(`${refusal} Choose the date on the Season page.`);
    expect(alert?.querySelector('a')?.getAttribute('href')).toBe(`/h/${houseId}/season`);
    expect(refresh).not.toHaveBeenCalled();
  });
});
