// Exercise the lease boundary with PostgreSQL, and optionally the installed mini PC worker.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { ResendMailbox } from '../src/server/adapters/ResendMailbox.js';
import { PublicPriorityInbox } from '../src/server/application/PublicPriorityInbox.js';
import { createPublicInboxApi } from '../src/server/http/PublicInboxApi.js';
import { SummaryWorkerApi } from '../src/server/http/SummaryWorkerApi.js';
import { createTestStore } from './postgres-fixture.js';
import { PostgresPortal } from '../src/server/infrastructure/PostgresPortal.js';

// Temporary loopback forwarding lets the hardware exercise the actual HTTP worker against a test database.
async function runMiniPc(port: number, secret: string) {
  await new Promise<void>((resolve, reject) => {
    const child = execFile('ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ExitOnForwardFailure=yes', '-R', `127.0.0.1:${port}:127.0.0.1:${port}`, 'minipc',
      `read -r SUMMARY_WORKER_SECRET && export SUMMARY_WORKER_SECRET SUMMARY_API_URL=http://127.0.0.1:${port} && python3 ~/.local/share/jev-summary/summary_worker.py --once`],
    { timeout: 150000 }, error => error ? reject(error) : resolve());
    child.stdin!.end(secret + '\n');
  });
}

test('priority appears offline, summaries survive reconnect and stale claims cannot overwrite them', async t => {
  const db = await createTestStore();
  const portalStore = await PostgresPortal.open(db);
  const secret = randomBytes(32).toString('hex');
  const receiver = new ResendMailbox('fixture', 'fixture');
  const urgent = randomUUID();
  const background = 'All shelves have been counted and the packing slips are already filed. '.repeat(160);
  const request = 'Please approve the checklist by Friday at noon.';
  const arrived = new Date().toISOString();
  t.mock.method(receiver, 'fetch', async (id: string) => ({
    subject: id === urgent ? 'Approval needed' : 'Library newsletter',
    text: id === urgent ? background + '\n\n' + request : 'The library now opens on Sundays. info@example.org',
    from: '', receivedAt: arrived,
  }));
  const inbox = await PublicPriorityInbox.open(db, { async classify(input) {
    return input.subject === 'Approval needed' ? { Emergency: 0, Urgent: 1, Routine: 0 } : { Emergency: 0, Urgent: 0, Routine: 1 };
  } }, receiver, true);
  const server = createPublicInboxApi(inbox, undefined, new SummaryWorkerApi(db.pool, secret)).listen(0, '127.0.0.1');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); await db.pool.end(); });
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const root = 'http://127.0.0.1:' + port + '/v1';
  const post = (action: string, body = {}, credential = secret) => fetch(root + '/summary-jobs/' + action, {
    method: 'POST', headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const deliver = async (id: string) => {
    await inbox.acceptDelivery(id, arrived);
    await inbox.reviewPending(new AbortController().signal);
  };
  const snapshot = async () => (await fetch(root + '/priority?include=routine')).json();
  const worker = randomUUID();
  let calls = 0;
  const finish = async (example: string) => {
    if (process.env.JEV_MINIPC_TEST === '1') return runMiniPc(port, secret);
    const { claim } = await (await post('claim')).json();
    calls += example.includes('Friday') ? 3 : 1;
    assert.equal((await post('complete', { claim, summary: example, usage: { worker, calls } })).status, 204);
  };
  assert.equal((await post('claim', {}, 'wrong')).status, 401);
  await deliver(urgent);
  const queued = await db.pool.query('SELECT summary_input FROM jev_priority_messages WHERE provider_id=$1', [urgent]);
  assert.ok(background.length > 10000);
  assert.ok(queued.rows[0].summary_input.endsWith(request));
  await finish('Approve the checklist by Friday at noon.');
  assert.match((await snapshot()).cards[0].summary, /Friday/i);

  const routine = randomUUID();
  await deliver(routine);
  await deliver(routine);
  const offline = await snapshot();
  assert.equal(offline.routineCount, 1);
  assert.equal(offline.summariesPending, true);
  assert.equal(offline.routineMessages[0].summary, undefined);
  const stale = await (await post('claim')).json();
  assert.equal((await post('renew', { claim: stale.claim })).status, 204);
  assert.equal(stale.text, 'The library now opens on Sundays.');
  assert.equal((await post('claim')).status, 204);
  await db.pool.query("UPDATE jev_priority_messages SET summary_lease_until=now() WHERE summary_claim=$1", [stale.claim]);
  assert.equal((await post('renew', { claim: stale.claim })).status, 409);
  assert.equal((await post('complete', { claim: stale.claim, summary: 'Stale' })).status, 409);
  await finish('The library opens on Sundays.');
  const online = await snapshot();
  assert.equal(online.cards.length, 1);
  assert.equal(online.routineMessages.length, 1);
  assert.match(online.routineMessages[0].summary, /Sunday/i);
  assert.equal(online.summariesPending, undefined);
  const { localModel } = await portalStore.dashboard();
  assert.equal(localModel.emailsSummarized, 2);
  assert.ok(localModel.calls >= 4);
  const retryWorker = randomUUID();
  for (const count of [2, 2, 1]) {
    assert.equal((await post('claim', { usage: { worker: retryWorker, calls: count } })).status, 204);
  }
  assert.deepEqual((await portalStore.dashboard()).localModel, { emailsSummarized: 2, calls: localModel.calls + 2 });
  assert.equal((await db.pool.query('SELECT id FROM jev_priority_messages WHERE summary_input IS NOT NULL')).rowCount, 0);
  await deliver(randomUUID());
  await db.pool.query("UPDATE jev_priority_messages SET summary_expires_at=now() WHERE summary_input IS NOT NULL");
  assert.equal((await post('claim')).status, 204);
  await SummaryWorkerApi.clearExpired(db.pool);
  assert.equal((await db.pool.query('SELECT id FROM jev_priority_messages WHERE summary_input IS NOT NULL')).rowCount, 0);
});
