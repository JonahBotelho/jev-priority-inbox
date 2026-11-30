// Global traffic counts completed responses, independently of personal usage and receipt recovery.
import type { NextFunction, Request, Response } from 'express';
import type { EndpointStat } from '../../shared/portal.js';

type TrackedRoute = Omit<EndpointStat, 'requests'>;
export interface EndpointStatsStore {
  recordEndpointHit(method: string, endpoint: string): Promise<void>;
}

const trackedMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

export class EndpointStatsTracker {
  static readonly trackedCatalog: readonly TrackedRoute[] = [
    { method: 'POST', endpoint: '/v1/summary-jobs/claim' },
    { method: 'POST', endpoint: '/v1/summary-jobs/renew' },
    { method: 'POST', endpoint: '/v1/summary-jobs/complete' },
    { method: 'GET', endpoint: '/v1/health' },
    { method: 'GET', endpoint: '/v1/priority' },
    { method: 'POST', endpoint: '/v1/inbound' },
    { method: 'POST', endpoint: '/v1/auth/register' },
    { method: 'POST', endpoint: '/v1/auth/login' },
    { method: 'POST', endpoint: '/v1/auth/logout' },
    { method: 'GET', endpoint: '/v1/auth/me' },
    { method: 'POST', endpoint: '/v1/classify' },
    { method: 'POST', endpoint: '/v1/demo/inference' },
    { method: 'POST', endpoint: '/v1/demo/receipts' },
    { method: 'GET', endpoint: '/v1/classifications' },
    { method: 'PUT', endpoint: '/v1/classifications/:id' },
    { method: 'DELETE', endpoint: '/v1/classifications/:id' },
    { method: 'GET', endpoint: '/v1/usage/me' },
    { method: 'GET', endpoint: '/v1/admin/dashboard' },
  ];

  // CORS and JSON middleware can finish a recognized request before Express sets req.route.
  private static readonly catalogMatchers = EndpointStatsTracker.trackedCatalog.map(route => ({
    ...route,
    pattern: new RegExp(`^${route.endpoint.replace(/:\w+/g, '[^/]+')}/?$`, 'i'),
  }));

  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly store: EndpointStatsStore) {}

  // Update the active router mount prefix while attaching at most one response hook per request.
  track(prefix = '') {
    return (req: Request, res: Response, next: NextFunction) => {
      res.locals.endpointPrefix = prefix;
      if (!res.locals.endpointListenerAttached) {
        res.locals.endpointListenerAttached = true;
        res.on('finish', () => this.onFinish(req, res));
      }
      next();
    };
  }

  mergeWithCatalog(stored: EndpointStat[]): EndpointStat[] {
    const merged = new Map<string, EndpointStat>();
    for (const item of EndpointStatsTracker.trackedCatalog) {
      merged.set(`${item.method} ${item.endpoint}`, { ...item, requests: 0 });
    }
    for (const row of stored) {
      merged.set(`${row.method} ${row.endpoint}`, row);
    }
    return [...merged.values()].sort(
      (a, b) => b.requests - a.requests || a.endpoint.localeCompare(b.endpoint) || a.method.localeCompare(b.method),
    );
  }

  async flush(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  private onFinish(req: Request, res: Response): void {
    const method = req.method.toUpperCase();
    const endpoint = this.resolveEndpoint(req, res);
    if (!endpoint) return;

    const write = this.store.recordEndpointHit(method, endpoint)
      .catch((error: unknown) => {
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unknown';
        console.error(`Failed to record endpoint statistics (${method} ${endpoint}): ${code}`);
      })
      .finally(() => { this.pending.delete(write); });
    this.pending.add(write);
  }

  private resolveEndpoint(req: Request, res: Response): string | undefined {
    if (!trackedMethods.has(req.method)) return undefined;
    const routePath = req.route?.path;
    if (typeof routePath === 'string') {
      const endpoint = `${res.locals.endpointPrefix}${routePath}`.replace(/\/+$/, '');
      return endpoint.startsWith('/v1/') ? endpoint : undefined;
    }
    const path = req.originalUrl.split('?', 1)[0];
    return EndpointStatsTracker.catalogMatchers.find(route =>
      route.method === req.method && route.pattern.test(path))?.endpoint;
  }
}
