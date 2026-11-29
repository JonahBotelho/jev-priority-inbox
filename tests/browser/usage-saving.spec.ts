// Browser-visible decisions and persistent receipt recovery while the real usage table rejects writes.
import { test, expect } from '@playwright/test';
import { Pool } from 'pg';
import { en } from '../../src/locales/en.js';
import { portalText as text } from '../../src/locales/portal.js';

for (const outcome of ['success', 'provider failure'] as const) {
  test(`the browser shows ${outcome} before usage saves and recovers its receipt after reload`, async ({ page }) => {
    const api = 'http://127.0.0.1:3101/v1';
    const databaseUrl = new URL(process.env.JEV_TEST_PG_URL!);
    expect(databaseUrl.hostname).toBe('127.0.0.1');
    expect(databaseUrl.username).toBe('jev_test');
    const pool = new Pool({ connectionString: databaseUrl.href });
    try {
      const registration = await page.request.post(api + '/auth/register', {
        data: { email: `async-${outcome === 'success' ? 'decision' : 'failure'}@example.test`, password: 'local-browser-password' },
      });
      expect(registration.status()).toBe(201);
      const { id } = await registration.json();
      expect(id).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
      await page.goto('/app');
      await expect(page.getByText(text.emptyHistory)).toBeVisible();
      await page.clock.install();
      await pool.query("UPDATE api_user_endpoint_stats SET requests=19 WHERE user_id=$1 AND endpoint='/v1/classifications'", [id]);
      let inferenceCalls = 0;
      page.on('request', request => { if (request.url().endsWith('/v1/demo/inference')) inferenceCalls++; });
      const pending = () => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('jev.demo.')).length);

      // The UUID comes from our own disposable registration and is validated before use in this DDL.
      await pool.query(`ALTER TABLE api_user_endpoint_stats ADD CONSTRAINT browser_usage_outage CHECK (user_id <> '${id}') NOT VALID`);
      try {
        const input = outcome === 'success' ? en.fixtures.outage : { subject: 'Unrecognized test fixture', text: 'Force the loopback provider to fail.' };
        await page.getByLabel(text.subject).fill(input.subject);
        await page.getByLabel(text.message).fill(input.text);
        const response = page.waitForResponse(res => res.url().endsWith('/v1/demo/inference') && res.request().method() === 'POST');
        await page.getByRole('button', { name: text.classify, exact: true }).click();
        expect((await response).status()).toBe(outcome === 'success' ? 200 : 502);
        const decision = page.getByRole('region', { name: text.decision });
        await expect(decision).toContainText(outcome === 'success' ? en.tiers.Emergency : text.providerError);
        await expect(page.getByRole('button', { name: text.retrySave })).toBeVisible();
        expect(await pending()).toBe(1);
        expect((await (await page.request.get(api + '/usage/me')).json()).requests).toBe(19);
        expect((await pool.query('SELECT count(*)::int AS count FROM api_usage WHERE user_id=$1', [id])).rows[0].count).toBe(0);

        await page.reload();
        await expect(page.getByRole('button', { name: text.retrySave })).toBeVisible();
        expect(await pending()).toBe(1);
        if (outcome === 'success') {
          await expect(page.getByRole('region', { name: text.history }).locator('tbody tr')).toContainText(en.tiers.Emergency);
        }
      } finally {
        await pool.query('ALTER TABLE api_user_endpoint_stats DROP CONSTRAINT browser_usage_outage');
      }
      await page.clock.fastForward(30000);
      await expect.poll(pending).toBe(0);
      await expect(page.getByRole('region', { name: text.usageLabel })).toContainText(text.freeLimitWarning);
      const counts = await pool.query(
        "SELECT requests FROM api_user_endpoint_stats WHERE user_id=$1 AND endpoint='/v1/demo/inference'", [id],
      );
      expect(counts.rows).toEqual([{ requests: 1 }]);
      expect(inferenceCalls).toBe(1);
      const records = await pool.query('SELECT status FROM api_usage WHERE user_id=$1', [id]);
      expect(records.rows).toEqual([{ status: outcome === 'success' ? 200 : 502 }]);
    } finally {
      await pool.end();
    }
  });
}
