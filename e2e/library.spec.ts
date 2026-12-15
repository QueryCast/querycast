import { test, expect } from '@playwright/test';

test('create a report and return to it through history', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'New report' }).click();
  await expect(page).toHaveURL(/\/r\//);
  const reportUrl = page.url();
  await page.goto('/');
  // By address: other specs put their own reports in this server's library.
  await page.locator(`a[href="${new URL(reportUrl).pathname}"]`).click();
  await expect(page).toHaveURL(reportUrl);
  await page.goBack();
  await expect(page.getByRole('button', { name: 'New report' })).toBeVisible();
});

test('deep links open view mode and missing reports offer a way back', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'New report' }).click();
  await expect(page).toHaveURL(/\/r\//);
  const url = page.url();
  await page.goto(`${url}#view`);
  await expect(page.getByRole('button', { name: 'New report' })).toHaveCount(0);
  await page.reload();
  await expect(page).toHaveURL(`${url}#view`);
  await page.goto('/r/missing');
  await expect(page.getByRole('heading', { name: 'Report not found' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to library' }).click();
  await expect(page.getByRole('button', { name: 'New report' })).toBeVisible();
});

test('inline rename supports Enter and Escape, duplicate copies cleanly, and delete uses a confirmation dialog', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'New report' }).click();
  await expect(page).toHaveURL(/\/r\//);
  const { pathname } = new URL(page.url());
  await page.goto('/');

  const title = `Quarterly Review ${Date.now()}`;
  const row = page.getByRole('listitem').filter({ has: page.locator(`a[href="${pathname}"]`) });
  await row.getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  const input = page.getByRole('textbox', { name: 'Report name' });
  await expect(input).toBeFocused();
  await input.fill('Cancelled title');
  await input.press('Escape');
  await expect(row.getByText('Untitled report', { exact: true })).toBeVisible();

  await row.getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await input.fill(title);
  await input.press('Enter');
  await expect(page.getByText(title, { exact: true })).toBeVisible();

  await page.getByRole('listitem').filter({ hasText: title }).getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(page.getByText(`${title} (copy)`, { exact: true })).toBeVisible();
  await expect(page.getByRole('status')).toContainText(`${title} (copy)`);
  const original = page.getByRole('listitem').filter({ hasText: title }).filter({ hasNotText: '(copy)' });
  await original.getByRole('link').click();
  await expect(page.getByLabel('Report name')).toHaveValue(title);
  await page.goto('/');

  const copyRow = page.getByRole('listitem').filter({ hasText: `${title} (copy)` });
  await copyRow.getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete report' });
  await expect(dialog).toContainText(`${title} (copy)`);
  await expect(dialog).toContainText('can’t be undone');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(`${title} (copy)`, { exact: true })).toBeVisible();

  await copyRow.getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText(`${title} (copy)`, { exact: true })).toHaveCount(0);

  await original.getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText(title, { exact: true })).toHaveCount(0);
});
