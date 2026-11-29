// Validate the document served to Swagger UI against the routes mounted by the live app.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { METHODS } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import SwaggerParser from '@apidevtools/swagger-parser';
import type { Router } from 'express';
import { PortalApi } from '../src/server/application/PortalApi.js';
import { PublicPriorityInbox } from '../src/server/application/PublicPriorityInbox.js';
import { createPublicInboxApi } from '../src/server/http/PublicInboxApi.js';
import { createTestStore } from './postgres-fixture.js';

function mountedOperations(router: Router, prefix = ''): string[] {
  const operations = new Set<string>();
  for (const { route } of router.stack) {
    if (!route) continue;
    if (typeof route.path !== 'string') continue;
    const path = (prefix + route.path).replace(/:([\w]+)/g, '{$1}');
    if (!path.startsWith('/v1/')) continue;
    for (const handler of route.stack) operations.add(handler.method.toUpperCase() + ' ' + path);
  }
  return [...operations];
}

test('the public OpenAPI document validates and lists every mounted API operation', async t => {
  const database = await createTestStore();
  const portal = await PortalApi.open(database, undefined, { PUBLIC_URL: 'http://localhost:8000' });
  const app = createPublicInboxApi(await PublicPriorityInbox.open(database), portal);
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await database.pool.end();
  });
  await once(server, 'listening');

  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/openapi.json`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /application\/json/);
  const { paths } = await SwaggerParser.validate(await response.json(), { resolve: { external: false } });
  assert.ok(paths);
  const documented = Object.entries(paths).flatMap(([path, item]) => Object.keys(item ?? {})
    .map(method => method.toUpperCase()).filter(method => METHODS.includes(method)).map(method => method + ' ' + path));
  const mounted = [...mountedOperations(app.router), ...mountedOperations(portal.router, '/v1')];
  assert.deepEqual(documented.sort(), mounted.sort());
});
