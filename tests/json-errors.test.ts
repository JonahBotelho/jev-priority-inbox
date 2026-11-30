// Exercise real error responses and compare their messages and media types with the served OpenAPI contract.
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { test, type TestContext } from 'node:test';
import SwaggerParser from '@apidevtools/swagger-parser';
import { apiErrorText as errors } from '../src/locales/apiErrors.js';
import { en } from '../src/locales/en.js';
import { portalText } from '../src/locales/portal.js';
import { createPublicInboxApi } from '../src/server/http/PublicInboxApi.js';
import { openApiDocument } from '../src/server/http/ApiDocumentation.js';
import { PortalApi } from '../src/server/application/PortalApi.js';
import { PublicPriorityInbox } from '../src/server/application/PublicPriorityInbox.js';
import { PostgresPortal } from '../src/server/infrastructure/PostgresPortal.js';
import { ResendMailbox } from '../src/server/adapters/ResendMailbox.js';
import { createTestStore } from './postgres-fixture.js';

interface DocumentedResponse {
  content: { 'application/json': { examples: Record<string, { value: { error: string } }> } };
}
interface ErrorDocument {
  paths: Record<string, Record<string, { responses: Record<string, DocumentedResponse> }>>;
}
const specification = SwaggerParser.dereference(JSON.parse(JSON.stringify(openApiDocument)), { resolve: { external: false } });
const webhookKey = Buffer.from('local-contract-test-key');
const administrator = { email: 'json-admin@example.test', password: 'local-admin-password' };
const missingId = '00000000-0000-4000-8000-000000000999';

function signed(payload: string) {
  const id = 'msg_' + randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', webhookKey).update(`${id}.${timestamp}.${payload}`).digest('base64');
  return { 'Content-Type': 'application/json', 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': 'v1,' + signature };
}

async function openApi(t: TestContext, receiving = true, withPortal = true) {
  const database = await createTestStore();
  const receiver = receiving ? new ResendMailbox('local-test-key', 'whsec_' + webhookKey.toString('base64')) : undefined;
  const inbox = await PublicPriorityInbox.open(database, undefined, receiver);
  const portal = withPortal ? await PortalApi.open(database, undefined, {
    PUBLIC_URL: 'http://127.0.0.1', INITIAL_ADMIN_EMAIL: administrator.email, INITIAL_ADMIN_PASSWORD: administrator.password,
  }) : undefined;
  const server = createPublicInboxApi(inbox, portal).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await portal?.close();
    await portal?.endpointStats.flush();
    await database.pool.end();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, method = 'GET', body?: string | Uint8Array, headers: Record<string, string> = {}) =>
    fetch(base + path, { method, body: body as BodyInit | undefined, headers, signal: AbortSignal.timeout(5000) });
  return { call, inbox, receiver, portal };
}

async function expectError(response: Response, status: number, message: string, method?: string, path?: string) {
  assert.equal(response.status, status);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/);
  const payload = await response.json();
  assert.equal(payload.error, message);
  assert.ok(Object.keys(payload).every(key => key === 'error' || key === 'receipt'));
  assert.doesNotMatch(JSON.stringify(payload), /private-diagnostic|postgresql:\/\/|stack|<!doctype/i);
  if (method && path) {
    const document = await specification as unknown as ErrorDocument;
    const contract = document.paths[path][method].responses[String(status)];
    assert.ok(contract, `${method} ${path} is missing ${status}`);
    assert.ok(Object.values(contract.content['application/json'].examples).some(example => example.value.error === message));
  }
  return payload;
}

test('unknown routes, public failures and raw webhook failures return documented JSON', async t => {
  const { call, inbox, receiver } = await openApi(t);
  for (const path of ['/missing-resource', '/v1', '/v1/missing-resource', '/v1/auth/missing']) {
    await expectError(await call(path), 404, errors.endpointNotFound);
  }
  await expectError(await call('/v1/health', 'POST'), 404, errors.endpointNotFound);
  t.mock.method(inbox, 'snapshot', async () => { throw new Error('private-diagnostic'); });
  await expectError(await call('/v1/priority'), 503, errors.inboxUnavailable, 'get', '/v1/priority');

  const example = openApiDocument.paths['/v1/inbound'].post.requestBody.content['application/json'].example;
  const body = JSON.stringify(example);
  const accepted = await call('/v1/inbound', 'POST', body, signed(body));
  assert.equal(accepted.status, 200);
  assert.match(accepted.headers.get('content-type') ?? '', /^application\/json/);
  assert.deepEqual(await accepted.json(), { status: 'ok' });

  await expectError(await call('/v1/inbound', 'POST', body, { 'Content-Type': 'application/json' }),
    401, errors.invalidSignature, 'post', '/v1/inbound');
  const invalid = JSON.stringify({ ...example, data: { ...example.data, received_for: undefined } });
  await expectError(await call('/v1/inbound', 'POST', invalid, signed(invalid)),
    400, errors.invalidDelivery, 'post', '/v1/inbound');
  await expectError(await call('/v1/inbound', 'POST', body, { 'Content-Type': 'text/plain' }),
    415, errors.unsupportedMedia, 'post', '/v1/inbound');
  await expectError(await call('/v1/inbound', 'POST', gzipSync(body), { ...signed(body), 'Content-Encoding': 'gzip' }),
    415, errors.unsupportedMedia, 'post', '/v1/inbound');
  await expectError(await call('/v1/inbound', 'POST', 'x'.repeat(256 * 1024 + 1), signed(body)),
    413, errors.tooLarge, 'post', '/v1/inbound');

  t.mock.method(inbox, 'acceptDelivery', async () => { throw new Error('private-diagnostic'); });
  await expectError(await call('/v1/inbound', 'POST', body, signed(body)),
    503, errors.deliveryUnavailable, 'post', '/v1/inbound');
  t.mock.method(receiver!, 'verify', () => { throw new Error('private-diagnostic'); });
  await expectError(await call('/v1/inbound', 'POST', body, signed(body)),
    500, errors.internal, 'post', '/v1/inbound');
});

test('the public app keeps JSON error handling when the account portal is absent', async t => {
  const { call } = await openApi(t, false, false);
  await expectError(await call('/v1/missing'), 404, errors.endpointNotFound);
  await expectError(await call('/v1/inbound', 'POST', '{}', { 'Content-Type': 'application/json' }),
    503, errors.receivingUnavailable, 'post', '/v1/inbound');
  await expectError(await call('/v1/inbound', 'POST', 'x'.repeat(256 * 1024 + 1), { 'Content-Type': 'application/json' }),
    413, errors.tooLarge, 'post', '/v1/inbound');
});

test('portal authentication, parser, authorization and storage errors match Swagger', async t => {
  const { call } = await openApi(t);
  const json = { 'Content-Type': 'application/json' };
  for (const [method, path, template] of [
    ['GET', '/v1/auth/me'], ['GET', '/v1/usage/me'], ['GET', '/v1/classifications'], ['GET', '/v1/admin/dashboard'],
    ['POST', '/v1/classify'], ['POST', '/v1/demo/inference'], ['POST', '/v1/demo/receipts'],
    ['PUT', '/v1/classifications/' + missingId, '/v1/classifications/{id}'],
    ['DELETE', '/v1/classifications/' + missingId, '/v1/classifications/{id}'],
  ]) {
    await expectError(await call(path, method), 401, en.unauthorized, method.toLowerCase(), template ?? path);
  }
  await expectError(await call('/v1/auth/register', 'POST', '{', json), 400, en.invalid, 'post', '/v1/auth/register');
  await expectError(await call('/v1/auth/register', 'POST', '{}', json), 400, en.invalidPassword, 'post', '/v1/auth/register');
  await expectError(await call('/v1/auth/login', 'POST', 'x'.repeat(128 * 1024 + 1), json),
    413, errors.tooLarge, 'post', '/v1/auth/login');
  await expectError(await call('/v1/auth/login', 'POST', '{}', { 'Content-Type': 'application/json; charset=iso-8859-1' }),
    415, errors.unsupportedMedia, 'post', '/v1/auth/login');
  await expectError(await call('/v1/auth/login', 'POST', '{}', { ...json, Origin: 'https://blocked.example' }),
    403, en.forbidden, 'post', '/v1/auth/login');

  const credentials = JSON.stringify({ email: 'json-reader@example.test', password: 'local-reader-password' });
  const registered = await call('/v1/auth/register', 'POST', credentials, json);
  assert.equal(registered.status, 201);
  const cookie = registered.headers.get('set-cookie')!.split(';')[0];
  const headers = { ...json, Cookie: cookie };
  await expectError(await call('/v1/auth/register', 'POST', credentials, json), 409, portalText.duplicate, 'post', '/v1/auth/register');
  await expectError(await call('/v1/admin/dashboard', 'GET', undefined, headers),
    403, portalText.adminRequired, 'get', '/v1/admin/dashboard');
  await expectError(await call('/v1/classifications/' + missingId, 'PUT', '{"tier":"invalid"}', headers),
    400, portalText.invalidClassificationUpdate, 'put', '/v1/classifications/{id}');
  await expectError(await call('/v1/classifications/' + missingId, 'DELETE', undefined, headers),
    404, portalText.classificationNotFound, 'delete', '/v1/classifications/{id}');
  for (const path of ['/v1/classify', '/v1/demo/inference']) {
    await expectError(await call(path, 'POST', '{}', headers), 400, en.invalidClassification, 'post', path);
    const failure = await expectError(await call(path, 'POST', JSON.stringify(en.fixtures.signoff), headers),
      503, en.classifierNotConfigured, 'post', path);
    assert.ok(failure.receipt?.signature);
  }
  await expectError(await call('/v1/demo/receipts', 'POST', '{}', headers), 400, en.invalid, 'post', '/v1/demo/receipts');
  const badCredentials = JSON.stringify({ email: 'absent@example.test', password: 'wrong-password' });
  for (let i = 0; i < 10; i++) {
    await expectError(await call('/v1/auth/login', 'POST', badCredentials, json), 401, portalText.credentials, 'post', '/v1/auth/login');
  }
  await expectError(await call('/v1/auth/login', 'POST', badCredentials, json),
    429, portalText.attempts, 'post', '/v1/auth/login');

  t.mock.method(PostgresPortal.prototype, 'authenticateSession', async () => { throw new Error('private-diagnostic'); });
  await expectError(await call('/v1/auth/me', 'GET', undefined, headers), 503, en.unavailable, 'get', '/v1/auth/me');
});
