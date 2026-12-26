import { expect, test, type Page } from '@playwright/test';

/** The hero draws in software WebGL here, so its first frame can take several seconds. */
const FIRST_FRAME = { timeout: 20_000 };

/** Frames that page scripts asked for and got during two seconds. */
async function framesDrawn(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const before = window.heroFrames;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    return window.heroFrames - before;
  });
}

declare global {
  interface Window {
    heroFrames: number;
  }
}

test.describe('landing hero (#173)', () => {
  test('stops drawing while the table is out of view, and goes on when it is back', async ({
    page,
  }) => {
    test.slow(); // software WebGL draws a frame or two a second
    await page.setViewportSize({ width: 480, height: 480 });
    await page.addInitScript(() => {
      window.heroFrames = 0;
      const request = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (run) =>
        request((now) => {
          window.heroFrames += 1;
          run(now);
        });
    });
    await page.goto('/');
    await expect(page.locator('.lp-stage[data-ready="true"]')).toBeVisible(FIRST_FRAME);
    expect(await framesDrawn(page)).toBeGreaterThan(0);

    const cast = page.locator('.lp-cast');
    // Playwright's own scroll waits for steady frames, which this page is too slow to give here.
    await cast.evaluate((list) => list.scrollIntoView({ behavior: 'instant', block: 'center' }));
    await expect(cast).toHaveAttribute('data-onscreen');
    await expect(page.locator('.lp-stage')).not.toBeInViewport();
    await expect.poll(() => framesDrawn(page), FIRST_FRAME).toBe(0);

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await expect.poll(() => framesDrawn(page), FIRST_FRAME).toBeGreaterThan(0);
    await expect(cast).not.toHaveAttribute('data-onscreen');
  });

  test('shows the still and loads no 3D scene for a visitor who asks for less motion', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const requests: string[] = [];
    page.on('request', (request) => requests.push(new URL(request.url()).pathname));
    let sceneCode = 0;
    page.on('response', async (response) => {
      if (!response.url().endsWith('.js')) return;
      if ((await response.text()).includes('WebGLRenderer')) sceneCode += 1;
    });
    await page.goto('/', { waitUntil: 'networkidle' });

    await expect(page.locator('.lp-stage[data-fallback="true"]')).toBeVisible();
    await expect(page.locator('.lp-caption')).toContainText('3… Bg4');
    await expect(page.locator('.lp-sound')).toHaveCount(0);
    expect(requests.filter((path) => /house-set\.glb|silhouettes\/hand/.test(path))).toEqual([]);
    expect(sceneCode).toBe(0);
  });
});
