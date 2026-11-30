// Start the public inbox API and keep its durable review queue available for incoming mail.
import 'dotenv/config';
import { JevClassifier } from './adapters/Providers.js';
import { ResendMailbox } from './adapters/ResendMailbox.js';
import { PublicPriorityInbox } from './application/PublicPriorityInbox.js';
import { PortalApi } from './application/PortalApi.js';
import { createPublicInboxApi } from './http/PublicInboxApi.js';
import { PostgresInbox } from './infrastructure/PostgresInbox.js';
import { en } from '../locales/en.js';
import { SummaryWorkerApi } from './http/SummaryWorkerApi.js';

const port = Number(process.env.PORT ?? 8000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(en.config);
const database = await PostgresInbox.open(process.env.DATABASE_URL);
const classifier = JevClassifier.fromEnvironment();
const secret = process.env.SUMMARY_WORKER_SECRET?.trim();
if (secret && secret.length < 32) throw new Error(en.config);
const summaries = secret ? new SummaryWorkerApi(database.pool, secret) : undefined;
await SummaryWorkerApi.clearExpired(database.pool);
const cleanup = setInterval(() => void SummaryWorkerApi.clearExpired(database.pool)
  .catch(() => console.error(en.databaseUnavailable)), 60000);
cleanup.unref();
const inbox = await PublicPriorityInbox.open(database, classifier, ResendMailbox.fromEnvironment(), Boolean(summaries));
const portal = await PortalApi.open(database, classifier);
const server = createPublicInboxApi(inbox, portal, summaries).listen(port, () => console.log(en.listening, port));
const controller = new AbortController();
const reviewing = inbox.run(controller.signal).catch(() => console.error(en.unavailable));

function shutdown() {
  clearInterval(cleanup);
  controller.abort();
  server.close(() => { void Promise.all([reviewing, portal.endpointStats.flush(), portal.close()]).then(() => database.pool.end()); });
  server.closeAllConnections();
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
