// Exercise Swagger's own controls and the browser-managed session against the real API.
import { expect, test, type Page } from '@playwright/test';
import { METHODS } from 'node:http';
import { en } from '../../src/locales/en.js';
import openApi from '../../src/locales/openapi.json' with { type: 'json' };
import { apiErrorText } from '../../src/locales/apiErrors.js';

async function execute(page: Page, method: 'get' | 'post', path: string, body?: Record<string, string>) {
  const operation = page.locator('.opblock-' + method).filter({ has: page.locator(`[data-path="${path}"]`) });
  await operation.locator('.opblock-summary-control').click();
  await operation.getByRole('button', { name: 'Try it out' }).click();
  if (body) await operation.getByRole('textbox').fill(JSON.stringify(body));
  await operation.getByRole('button', { name: 'Execute', exact: true }).click();
  return operation.locator('.live-responses-table');
}

test('an instructor can sign in, classify an email and sign out from Swagger UI', async ({ page }) => {
  await page.goto('http://127.0.0.1:3101/doc/');
  await expect(page).toHaveTitle(openApi.info.title);
  await expect(await execute(page, 'get', '/v1/health')).toContainText('postgresql');

  const account = { email: 'admin@example.test', password: 'browser-test-only' };
  await expect(await execute(page, 'post', '/v1/auth/login', account)).toContainText(account.email);
  await expect(await execute(page, 'post', '/v1/classify', en.fixtures.signoff)).toContainText('"tier": "Urgent"');
  await expect(await execute(page, 'get', '/v1/usage/me')).toContainText('"successful"');
  await expect(await execute(page, 'post', '/v1/auth/logout')).toContainText('204');
  await expect(await execute(page, 'get', '/v1/auth/me')).toContainText('401');
  const invalidRegistration = await execute(page, 'post', '/v1/auth/register', { email: 'invalid', password: 'x' });
  await expect(invalidRegistration).toContainText(en.invalidPassword);
});

test('the documentation alias loads the same operations and the API returns a JSON 404', async ({ page }) => {
  await page.goto('http://127.0.0.1:3101/api-docs/');
  const operationCount = Object.values(openApi.paths).flatMap(path => Object.keys(path))
    .filter(key => METHODS.includes(key.toUpperCase())).length;
  await expect(page.locator('.opblock')).toHaveCount(operationCount);
  const missing = await page.request.get('http://127.0.0.1:3101/v1/missing-resource');
  expect(missing.status()).toBe(404);
  expect(missing.headers()['content-type']).toContain('application/json');
  expect(await missing.json()).toEqual({ error: apiErrorText.endpointNotFound });
});
