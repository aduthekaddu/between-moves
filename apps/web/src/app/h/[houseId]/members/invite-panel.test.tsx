// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvitePanel } from './invite-panel';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const token = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';
let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ token, expiresAt: '2026-09-09T10:00:00.000Z' }), {
      status: 201,
    }),
  );
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => callback());
  refresh.mockReset();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function submit() {
  const form = container.querySelector('form');
  expect(form).not.toBeNull();
  await act(async () => {
    form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

async function setEmail(address: string) {
  const email = container.querySelector<HTMLInputElement>('input[type="email"]');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(email, address);
    email!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function chooseKind(kind: 'shared' | 'single') {
  await act(async () =>
    container.querySelector<HTMLInputElement>(`input[value="${kind}"]`)!.click(),
  );
}

function keyAt(index: number) {
  const init = fetchMock.mock.calls[index]?.[1] as RequestInit;
  return new Headers(init.headers).get('Idempotency-Key');
}

describe('Invitation panel', () => {
  it('[BM-014] creates a shared link and shows it once, built from the returned token', async () => {
    await act(async () => root.render(<InvitePanel houseId="house" seatsLeft={5} />));
    await submit();

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/houses/house/invitations');
    expect(JSON.parse(String(init.body))).toEqual({ kind: 'shared' });
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    const link = container.querySelector<HTMLInputElement>('.invite-created__link');
    expect(link?.value).toBe(`${window.location.origin}/invitations/${token}`);
    expect(container.textContent).toContain('Copy it now: it is never shown again.');
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('[BM-014] sends a single-email invitation with the trimmed address', async () => {
    await act(async () => root.render(<InvitePanel houseId="house" seatsLeft={5} />));
    const single = container.querySelector<HTMLInputElement>('input[value="single"]');
    await act(async () => single!.click());
    await setEmail('  kenji@example.test ');
    await submit();

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      kind: 'single',
      intendedEmail: 'kenji@example.test',
    });
    expect(container.textContent).toContain('We’re emailing kenji@example.test.');
  });

  it('reuses a key after a lost reply or server error only for the same invitation', async () => {
    fetchMock
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new Error('Offline'))
      .mockRejectedValueOnce(new Error('Offline'));
    await act(async () => root.render(<InvitePanel houseId="house" seatsLeft={5} />));
    await submit();
    await submit();
    await submit();

    expect(keyAt(0)).toBeTruthy();
    expect(keyAt(1)).toBe(keyAt(0));
    expect(keyAt(2)).toBe(keyAt(0));

    await chooseKind('single');
    await setEmail('kenji@example.test');
    await submit();
    expect(keyAt(3)).not.toBe(keyAt(2));

    await setEmail('maya@example.test');
    await submit();
    expect(keyAt(4)).not.toBe(keyAt(3));
    expect(container.textContent).toContain('We’re emailing maya@example.test.');
  });

  it('keeps the key when the host restores the details after a lost reply', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Offline'));
    await act(async () => root.render(<InvitePanel houseId="house" seatsLeft={5} />));
    await chooseKind('single');
    await setEmail('kenji@example.test');
    await submit();
    await chooseKind('shared');
    await chooseKind('single');
    await setEmail('maya@example.test');
    await setEmail('kenji@example.test');
    await submit();

    expect(keyAt(1)).toBe(keyAt(0));
  });

  it.each([401, 403, 429])(
    'keeps the key after a %i, which does not say whether the lost request was created',
    async (status) => {
      fetchMock
        .mockRejectedValueOnce(new Error('Offline'))
        .mockResolvedValueOnce(new Response(null, { status }));
      await act(async () => root.render(<InvitePanel houseId="house" seatsLeft={5} />));
      await submit();
      await submit();
      await submit();

      expect(keyAt(1)).toBe(keyAt(0));
      expect(keyAt(2)).toBe(keyAt(0));
      expect(container.querySelector('.invite-created__link')).not.toBeNull();
    },
  );

  it('uses a new key for the next link after one is created', async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({ token, expiresAt: '2026-09-09T10:00:00.000Z' }, { status: 201 }),
    );
    await act(async () => root.render(<InvitePanel houseId="house" seatsLeft={5} />));
    await submit();
    await submit();

    expect(keyAt(1)).not.toBe(keyAt(0));
  });

  it('uses a new key on the next click after a conflict', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ code: 'idempotency_conflict' }, { status: 409 }),
    );
    await act(async () => root.render(<InvitePanel houseId="house" seatsLeft={5} />));
    await submit();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();

    await submit();
    expect(keyAt(1)).not.toBe(keyAt(0));
    expect(container.querySelector('.invite-created__link')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('[BM-014] explains a rate limit and never shows a link on failure', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await act(async () => root.render(<InvitePanel houseId="house" seatsLeft={5} />));
    await submit();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Too many invitations',
    );
    expect(container.querySelector('.invite-created')).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('[BM-014] disables invitations when the House is full', async () => {
    await act(async () => root.render(<InvitePanel houseId="house" seatsLeft={0} />));

    expect(container.textContent).toContain('Every seat is taken.');
    expect(container.querySelector<HTMLButtonElement>('.invite-form__submit')?.disabled).toBe(true);
  });
});
