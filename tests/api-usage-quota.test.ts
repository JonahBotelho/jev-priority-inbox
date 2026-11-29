// Quota boundaries and admission failures exercised through the real HTTP routes and PostgreSQL.
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import express from 'express';
import { en } from '../src/locales/en.js';
import { buildUsageQuota, freeApiCallLimit, type DemoReceipt, type PortalUser } from '../src/shared/portal.js';
import { jevModel } from '../src/shared/jev.js';
import { TypeSafeJev } from '../src/server/adapters/TypeSafeJev.js';
import { PortalApi } from '../src/server/application/PortalApi.js';
import { PublicPriorityInbox } from '../src/server/application/PublicPriorityInbox.js';
import { createPublicInboxApi } from '../src/server/http/PublicInboxApi.js';
import { createTestStore } from './postgres-fixture.js';

test('buildUsageQuota computes remaining free calls and threshold boundaries cleanly', () => {
  assert.equal(freeApiCallLimit, 20);
  assert.deepEqual(buildUsageQuota(0), { requests: 0, freeLimit: 20, remainingFreeCalls: 20, limitExceeded: false });
  assert.deepEqual(buildUsageQuota(19), { requests: 19, freeLimit: 20, remainingFreeCalls: 1, limitExceeded: false });
  assert.deepEqual(buildUsageQuota(20), { requests: 20, freeLimit: 20, remainingFreeCalls: 0, limitExceeded: true });
  assert.deepEqual(buildUsageQuota(25), { requests: 25, freeLimit: 20, remainingFreeCalls: 0, limitExceeded: true });
  assert.deepEqual(buildUsageQuota(-5), { requests: 0, freeLimit: 20, remainingFreeCalls: 20, limitExceeded: false });
});

async function openFixture(t: TestContext, env: NodeJS.ProcessEnv = {}, legacy = false) {
  const database = await createTestStore();
  const probabilities = { Emergency: 0.05, Urgent: 0.85, Routine: 0.1 };
  const classify = t.mock.fn(async () => probabilities);
  const providerResult = { model: jevModel, probabilities, inputTokens: 10, outputTokens: 1 };
  const infer = t.mock.method(TypeSafeJev.prototype, 'infer', async () => providerResult);
  const portal = await PortalApi.open(database, { classify }, { PUBLIC_URL: 'http://127.0.0.1', TYPESAFE_API_KEY: 'test-only',
    APP_JWT_SECRET: 'async-usage-test-secret'.repeat(2), ...env });
  const app = legacy ? express().use('/v1', portal.router, portal.legacyManagement)
    : createPublicInboxApi(await PublicPriorityInbox.open(database), portal);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await portal.close();
    await portal.endpointStats.flush();
    await database.pool.end();
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const request = (method: string, path: string, cookie = '', body?: unknown) => fetch(base + path, {
    method, headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  async function register(email: string) {
    const res = await request('POST', '/auth/register', '', { email, password: 'quota-test-password' });
    assert.equal(res.status, 201);
    const { id } = await res.json() as PortalUser;
    return { id, cookie: res.headers.get('set-cookie')!.split(';')[0] };
  }
  return { app, database, request, register, classify, infer, providerResult, portal };
}

test('both Jev endpoints return their result while usage writes are blocked, then cross the free limit', async t => {
  const { database, request, register, portal, infer, classify } = await openFixture(t);
  const member = await register('latency@example.test');
  await portal.endpointStats.flush();
  await database.pool.query(`INSERT INTO api_user_endpoint_stats (user_id,method,endpoint,requests)
    VALUES ($1,'GET','/v1/classifications',18)`, [member.id]);
  const blocker = await database.pool.connect();
  const message = { subject: 'Demo', text: 'Please review.' };
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock(734182005, hashtext($1))', [member.id]);
    for (const path of ['/demo/inference', '/classify']) {
      const response = await request('POST', path, member.cookie, message);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-api-usage-count'), null);
      const result = await response.json();
      assert.ok(result.inference?.probabilities || result.tier);
    }
    assert.equal((await database.pool.query('SELECT count(*)::int AS count FROM api_usage')).rows[0].count, 0);
    assert.equal(infer.mock.callCount(), 1);
    assert.equal(classify.mock.callCount(), 1);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  await t.waitFor(async () => {
    const usage = await (await request('GET', '/usage/me', member.cookie)).json();
    assert.equal(usage.requests, 20);
    assert.ok(usage.warning);
  }, { timeout: 5000 });
  assert.equal((await request('POST', '/demo/inference', member.cookie, message)).status, 200);
  await t.waitFor(async () => {
    assert.equal((await (await request('GET', '/usage/me', member.cookie)).json()).requests, 21);
  }, { timeout: 5000 });
});

test('server retries failed writes without a browser and duplicate signed acknowledgements count once', async t => {
  const { database, request, register, portal, infer } = await openFixture(t);
  const member = await register('retry@example.test');
  const other = await register('other@example.test');
  const errors = t.mock.method(console, 'error', () => {});
  await database.pool.query('ALTER TABLE api_user_endpoint_stats ADD CONSTRAINT test_outage CHECK (false) NOT VALID');
  const message = { subject: 'Demo', text: 'Please confirm by noon.' };
  const response = await request('POST', '/demo/inference', member.cookie, message);
  assert.equal(response.status, 200);
  const receipt = await response.json() as DemoReceipt;
  infer.mock.mockImplementationOnce(async () => { throw new Error('provider unavailable'); });
  const failed = await request('POST', '/demo/inference', member.cookie, message);
  assert.equal(failed.status, 502);
  const failureReceipt = (await failed.json()).receipt;
  await t.waitFor(() => assert.ok(errors.mock.callCount() > 0));
  assert.equal((await request('POST', '/demo/receipts', member.cookie, receipt)).status, 503);
  assert.equal((await database.pool.query('SELECT count(*)::int AS count FROM api_usage')).rows[0].count, 0);

  await database.pool.query('ALTER TABLE api_user_endpoint_stats DROP CONSTRAINT test_outage');
  await t.waitFor(async () => {
    const usage = await (await request('GET', '/usage/me', member.cookie)).json();
    assert.equal(usage.requests, 2);
    assert.equal(usage.successful, 1);
  }, { timeout: 6000 });
  const replays = await Promise.all(Array.from({ length: 8 }, (_, index) =>
    request('POST', '/demo/receipts', member.cookie, index % 2 ? receipt : failureReceipt)));
  assert.ok(replays.every(res => res.status === 204 && res.headers.get('x-api-usage-count') === '2'));
  assert.equal((await request('POST', '/demo/receipts', other.cookie, receipt)).status, 400);
  const changed = { ...receipt, inference: { ...receipt.inference, usageVersion: undefined } };
  assert.equal((await request('POST', '/demo/receipts', member.cookie, changed)).status, 400);
  assert.equal((await (await request('GET', '/usage/me', member.cookie)).json()).requests, 2);
  assert.equal(infer.mock.callCount(), 2);
  await portal.endpointStats.flush();
});

test('a commit-time failure rolls back the receipt and count while preserving the displayed Jev result', async t => {
  const { database, request, register, infer } = await openFixture(t);
  const member = await register('commit-failure@example.test');
  t.mock.method(console, 'error', () => {});
  await database.pool.query(`
    CREATE TABLE test_allowed_usage (requests integer PRIMARY KEY);
    ALTER TABLE api_user_endpoint_stats ADD FOREIGN KEY (requests)
      REFERENCES test_allowed_usage(requests) DEFERRABLE INITIALLY DEFERRED;
  `);
  const response = await request('POST', '/demo/inference', member.cookie, { subject: 'Demo', text: 'Review.' });
  assert.equal(response.status, 200);
  const receipt = await response.json();
  assert.equal((await request('POST', '/demo/receipts', member.cookie, receipt)).status, 503);
  assert.equal((await database.pool.query('SELECT count(*)::int AS count FROM api_usage')).rows[0].count, 0);
  assert.equal((await (await request('GET', '/usage/me', member.cookie)).json()).requests, 0);

  await database.pool.query('INSERT INTO test_allowed_usage VALUES (1)');
  await t.waitFor(async () => {
    assert.equal((await (await request('GET', '/usage/me', member.cookie)).json()).requests, 1);
  }, { timeout: 6000 });
  assert.equal((await request('POST', '/demo/receipts', member.cookie, receipt)).headers.get('x-api-usage-count'), '1');
  assert.equal(infer.mock.callCount(), 1);
});

test('a signed browser receipt recovers a failed write after server restart and accepts historical receipts', async t => {
  const { database, request, register, portal, infer } = await openFixture(t);
  const member = await register('restart@example.test');
  t.mock.method(console, 'error', () => {});
  await database.pool.query('ALTER TABLE api_user_endpoint_stats ADD CONSTRAINT test_outage CHECK (false) NOT VALID');
  const receipt = await (await request('POST', '/demo/inference', member.cookie, { subject: 'Demo', text: 'Review.' })).json() as DemoReceipt;
  assert.equal((await request('POST', '/demo/receipts', member.cookie, receipt)).status, 503);
  await portal.close();

  const restarted = await PortalApi.open(database, undefined, { PUBLIC_URL: 'http://127.0.0.1', APP_JWT_SECRET: 'async-usage-test-secret'.repeat(2) });
  const server = createPublicInboxApi(await PublicPriorityInbox.open(database), restarted).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await restarted.close();
    await restarted.endpointStats.flush();
  });
  const acknowledge = (body: unknown) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/demo/receipts`, {
    method: 'POST', headers: { Cookie: member.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  await database.pool.query('ALTER TABLE api_user_endpoint_stats DROP CONSTRAINT test_outage');
  assert.equal((await acknowledge(receipt)).headers.get('x-api-usage-count'), '1');
  assert.equal((await acknowledge(receipt)).headers.get('x-api-usage-count'), '1');

  const { usageVersion, endpoint, status, ...historical } = receipt.inference;
  historical.id = randomUUID();
  const signature = createHmac('sha256', 'async-usage-test-secret'.repeat(2))
    .update('jev-demo-receipt-v1\0').update(JSON.stringify(historical)).digest('base64url');
  assert.equal((await acknowledge({ inference: historical, signature })).headers.get('x-api-usage-count'), '1');
  assert.equal(infer.mock.callCount(), 1);
});

test('a classification update that rolls back also rolls back its usage increment', async t => {
  const { database, request, register } = await openFixture(t);
  const member = await register('rollback@example.test');
  const id = randomUUID();
  await database.pool.query("INSERT INTO api_usage (id,user_id,endpoint,tier) VALUES ($1,$2,'/v1/classify','Routine')", [id, member.id]);
  await database.pool.query("ALTER TABLE api_usage ADD CONSTRAINT test_change_failure CHECK (tier <> 'Emergency') NOT VALID");
  const update = () => request('PUT', '/classifications/' + id, member.cookie, { tier: 'Emergency' });
  assert.equal((await update()).status, 503);
  assert.equal((await (await request('GET', '/usage/me', member.cookie)).json()).requests, 0);
  assert.equal((await database.pool.query('SELECT tier FROM api_usage WHERE id=$1', [id])).rows[0].tier, 'Routine');
  await database.pool.query('ALTER TABLE api_usage DROP CONSTRAINT test_change_failure');
  const saved = await update();
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).tier, 'Emergency');
  assert.equal(saved.headers.get('x-api-usage-count'), '1');
});

test('a quota lookup does not wait for global traffic writes or another account’s usage transaction', async t => {
  const { database, request, register } = await openFixture(t);
  const reader = await register('reader@example.test');
  const busy = await register('busy@example.test');
  const blocker = await database.pool.connect();
  let busyRead: Promise<Response> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE api_endpoint_stats IN ACCESS EXCLUSIVE MODE');
    await blocker.query('SELECT pg_advisory_xact_lock(734182005, hashtext($1))', [busy.id]);
    busyRead = request('GET', '/classifications', busy.cookie);
    assert.equal((await request('GET', '/priority')).status, 200);
    await t.waitFor(async () => {
      const { rows } = await database.pool.query(
        `SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=734182005
         AND objid=hashtext($1)::oid AND NOT granted`, [busy.id],
      );
      assert.equal(rows.length, 1);
    });
    const own = await request('GET', '/usage/me', reader.cookie);
    assert.equal(own.status, 200);
    assert.equal((await own.json()).requests, 0);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  assert.equal((await busyRead).headers.get('x-api-usage-count'), '1');
});

test('archived account management commits role changes together with the administrator’s usage', async t => {
  const credentials = { email: 'quota-admin@example.test', password: 'local-admin-password' };
  const { database, request, register } = await openFixture(t, {
    INITIAL_ADMIN_EMAIL: credentials.email, INITIAL_ADMIN_PASSWORD: credentials.password,
  }, true);
  const member = await register('managed@example.test');
  const login = await request('POST', '/auth/login', '', credentials);
  assert.equal(login.status, 200);
  const adminCookie = login.headers.get('set-cookie')!.split(';')[0];
  const promote = (cookie: string) => request('PATCH', '/admin/users/' + member.id, cookie, { role: 'admin' });
  await database.pool.query('ALTER TABLE api_user_endpoint_stats ADD CONSTRAINT test_counter_outage CHECK (false) NOT VALID');
  assert.equal((await promote(member.cookie)).status, 403);
  assert.equal((await promote(adminCookie)).status, 503);
  const account = await request('GET', '/auth/me', member.cookie);
  assert.equal((await account.json()).role, 'user');
  assert.equal((await (await request('GET', '/usage/me', adminCookie)).json()).requests, 0);
  await database.pool.query('ALTER TABLE api_user_endpoint_stats DROP CONSTRAINT test_counter_outage');
  const result = await promote(adminCookie);
  assert.equal(result.status, 204);
  assert.equal(result.headers.get('x-api-usage-count'), '1');
});
