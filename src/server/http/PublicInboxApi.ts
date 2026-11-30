// Browser reads and signed provider deliveries share the public inbox service.
import express from 'express';
import { apiErrorText } from '../../locales/apiErrors.js';
import type { PublicPriorityInbox } from '../application/PublicPriorityInbox.js';
import type { PortalApi } from '../application/PortalApi.js';
import { mountApiDocumentation } from './ApiDocumentation.js';
import { ApiErrors } from './ApiErrors.js';
import { SummaryWorkerApi } from './SummaryWorkerApi.js';

export function createPublicInboxApi(inbox: PublicPriorityInbox, portal?: PortalApi, summaries?: SummaryWorkerApi) {
  const app = express();
  app.disable('x-powered-by');
  if (process.env.RENDER === 'true') app.set('trust proxy', 1);
  mountApiDocumentation(app);
  if (portal) app.use(portal.endpointStats.track());
  SummaryWorkerApi.mount(app, summaries);
  app.use(['/v1/health', '/v1/priority', '/v1/inbound'], (_request, response, next) => {
    response.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    next();
  });
  // The listener starts after migration. Liveness can respond before its traffic counter is written.
  app.get('/v1/health', (_request, response) => response.json({ status: 'ok', storage: 'postgresql' }));
  app.get('/v1/priority', async (request, response) => {
    try { response.json(await inbox.snapshot(request.query.include === 'routine')); }
    catch { ApiErrors.send(response, 503, apiErrorText.inboxUnavailable); }
  });
  app.post('/v1/inbound', express.raw({ type: 'application/json', limit: '256kb', inflate: false }), async (request, response) => {
    if (!inbox.receiving) { ApiErrors.send(response, 503, apiErrorText.receivingUnavailable); return; }
    if (!Buffer.isBuffer(request.body)) { ApiErrors.send(response, 415, apiErrorText.unsupportedMedia); return; }
    const event = inbox.receiving.verify(request.body, {
      id: request.get('svix-id') ?? '',
      timestamp: request.get('svix-timestamp') ?? '',
      signature: request.get('svix-signature') ?? '',
    });
    if (event.delivery) {
      // Resend retries on 503. Acknowledge only after the durable insert (or deduplication).
      try { await inbox.acceptDelivery(event.delivery.id, event.delivery.receivedAt); }
      catch { ApiErrors.send(response, 503, apiErrorText.deliveryUnavailable); return; }
    }
    if (event.status === 200) response.json({ status: 'ok' });
    else ApiErrors.send(response, event.status, event.status === 401 ? apiErrorText.invalidSignature : apiErrorText.invalidDelivery);
  });
  app.use(ApiErrors.handler(500));
  if (portal) app.use('/v1', portal.router);
  app.use(ApiErrors.notFound);
  app.use(ApiErrors.handler(500));
  return app;
}
