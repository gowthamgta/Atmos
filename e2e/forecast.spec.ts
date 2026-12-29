import { expect, test } from './fixtures';

test.describe('forecast & meteogram', () => {
  test('renders Rain accumulation (raintot) layer in mm with no errors', async ({ page, errors }) => {
    await page.goto('/#l=raintot');
    await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
    await page.waitForTimeout(2000);
    await expect(page.locator('body')).toContainText('mm');
    expect(errors).toEqual([]);
  });

  test('opens menu and shows forecast layers and models without errors', async ({ page, errors }) => {
    await page.goto('/');
    const rail = page.getByRole('navigation', { name: 'Quick layers' });
    await expect(rail).toBeVisible();
    await expect(rail.getByRole('button', { name: 'Rain', exact: true })).toHaveCount(0);
    const storms = rail.getByRole('button', { name: 'Thunderstorms' });
    await storms.scrollIntoViewIfNeeded();
    await expect(storms).toBeInViewport({ ratio: 0.99 });
    await page.getByRole('button', { name: /Menu/ }).click();
    await expect(page.locator('app-menu-panel')).toBeVisible();
    await expect(page.locator('app-menu-panel')).toContainText('Rain accumulation');
    await page.getByRole('tab', { name: 'Models' }).click();
    await expect(page.locator('app-menu-panel')).toContainText('Kralveth Blend');
    await expect(page.locator('app-menu-panel')).toContainText('ECMWF IFS');
    expect(errors).toEqual([]);
  });
});
