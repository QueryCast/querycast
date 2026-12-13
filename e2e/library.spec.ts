import { test, expect } from '@playwright/test';

test('create a report and return to it through history', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Create your first report' })).toBeVisible();
  await page.getByRole('button', { name: 'New report' }).click();
  await expect(page).toHaveURL(/\/r\//);
  const reportUrl = page.url();
  await page.goto('/');
  const rowLink = page.getByRole('listitem').getByRole('link', { name: /Untitled report/ });
  await expect(rowLink).toHaveCount(1);
  await rowLink.click();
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
  await page.goto('/');

  const row = page.getByRole('listitem').first();
  await row.getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  const input = page.getByRole('textbox', { name: 'Report name' });
  await expect(input).toBeFocused();
  await input.fill('Cancelled title');
  await input.press('Escape');
  await expect(page.getByText('Untitled report', { exact: true })).toBeVisible();

  await row.getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await input.fill('Quarterly Review');
  await input.press('Enter');
  await expect(page.getByText('Quarterly Review', { exact: true })).toBeVisible();

  await page.getByRole('listitem').filter({ hasText: 'Quarterly Review' }).getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(page.getByText('Quarterly Review (copy)', { exact: true })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Quarterly Review (copy)');
  const original = page.getByRole('listitem').filter({ hasText: 'Quarterly Review' }).filter({ hasNotText: '(copy)' });
  await original.getByRole('link').click();
  await expect(page.getByLabel('Report name')).toHaveValue('Quarterly Review');
  await page.goto('/');

  const copyRow = page.getByRole('listitem').filter({ hasText: 'Quarterly Review (copy)' });
  await copyRow.getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete report' });
  await expect(dialog).toContainText('Quarterly Review (copy)');
  await expect(dialog).toContainText('can’t be undone');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Quarterly Review (copy)', { exact: true })).toBeVisible();

  await copyRow.getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText('Quarterly Review (copy)', { exact: true })).toHaveCount(0);

  await original.getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('heading', { name: 'Create your first report' })).toBeVisible();
});
