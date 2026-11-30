// Invalid drafts stop at the form, without calling Jev or changing the user's saved usage.
import { expect, test, type Request } from '@playwright/test';
import { en } from '../../src/locales/en.js';
import { portalText as text } from '../../src/locales/portal.js';

test('whitespace-only drafts stay local and a corrected draft submits successfully', async ({ page }) => {
  const api = 'http://127.0.0.1:3101/v1';
  const registered = await page.request.post(api + '/auth/register', {
    data: { email: 'draft-validation@example.test', password: 'local-validation-password' },
  });
  expect(registered.status()).toBe(201);
  await page.goto('/app');
  await expect(page.getByText(text.emptyHistory)).toBeVisible();

  const requests: Request[] = [];
  const classificationPaths = new Set(['/v1/demo/inference', '/v1/classify', '/v1/demo/receipts']);
  page.on('request', request => {
    if (request.method() === 'POST' && classificationPaths.has(new URL(request.url()).pathname)) requests.push(request);
  });
  const readUsage = async () => (await (await page.request.get(api + '/usage/me')).json()).requests;
  const originalUsage = await readUsage();
  const decision = page.getByRole('region', { name: text.decision });
  const classify = page.getByRole('button', { name: text.classify, exact: true });
  const valid = en.fixtures.signoff;

  for (const draft of [
    { subject: '   ', text: valid.text },
    { subject: '\u00a0\u3000', text: valid.text },
    { subject: valid.subject, text: ' \t\n\r\n' },
    { subject: '   ', text: '\u00a0\u3000' },
  ]) {
    await page.getByLabel(text.subject).fill(draft.subject);
    await page.getByLabel(text.message).fill(draft.text);
    await classify.click();
    await expect(decision).toContainText(en.invalidClassification);
    await expect(classify).toBeEnabled();
    expect(requests).toHaveLength(0);
    expect(await readUsage()).toBe(originalUsage);
  }

  await page.getByLabel(text.subject).fill('  ' + valid.subject + '  ');
  await page.getByLabel(text.message).fill('\n ' + valid.text + ' \n');
  const response = page.waitForResponse(res => res.url().endsWith('/v1/demo/inference') && res.request().method() === 'POST');
  await classify.click();
  expect((await response).status()).toBe(200);
  await expect(decision).toContainText(en.tiers.Urgent);
  await expect(decision).not.toContainText(en.invalidClassification);
  const inferences = requests.filter(request => new URL(request.url()).pathname === '/v1/demo/inference');
  expect(inferences).toHaveLength(1);
  expect(inferences[0].postDataJSON()).toEqual(valid);
});
