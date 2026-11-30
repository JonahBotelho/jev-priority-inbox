// Authenticated portal routes share the inbox's Neon database and server-side Jev adapter.
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { en } from '../../locales/en.js';
import { apiErrorText } from '../../locales/apiErrors.js';
import { portalText as labels } from '../../locales/portal.js';
import { jevModel, readClassificationInput } from '../../shared/jev.js';
import { buildUsageQuota, readClassificationUpdate, type DemoAttempt, type PortalRole } from '../../shared/portal.js';
import type { Classifier } from '../adapters/Providers.js';
import { TypeSafeJev } from '../adapters/TypeSafeJev.js';
import { PriorityPolicy } from '../../shared/PriorityPolicy.js';
import type { PostgresInbox } from '../infrastructure/PostgresInbox.js';
import { PostgresPortal, type ClassificationChange } from '../infrastructure/PostgresPortal.js';
import { PortalAuth } from './PortalAuth.js';
import { BrowserDemoApi } from './BrowserDemoApi.js';
import { EndpointStatsTracker } from './EndpointStatsTracker.js';
import { ApiErrors } from '../http/ApiErrors.js';

const productionApi = 'https://jev-priority-inbox-api.onrender.com';
const productionClient = 'https://jev-priority-inbox-client.onrender.com';
const paths = ['/auth', '/classify', '/classifications', '/usage', '/admin', '/demo'];
const uuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export class PortalApi {
  readonly router = Router();
  readonly legacyManagement = Router();
  readonly endpointStats: EndpointStatsTracker;
  private readonly attempts = new Map<string, number>();
  private resetAttemptsAt = 0;

  private constructor(private readonly store: PostgresPortal, private readonly auth: PortalAuth,
    private readonly adminEmail: string, private readonly origins: Set<string>, private readonly demo: BrowserDemoApi, private readonly classifier?: Classifier) {
    this.endpointStats = new EndpointStatsTracker(store);
    const requireUser = this.authenticateWithUsage('read');
    const requireCountedUser = this.authenticateWithUsage('count');
    this.router.use(this.endpointStats.track('/v1'));
    this.router.use(paths, this.browserAccess, express.json({ limit: '128kb' }));
    this.router.post('/auth/register', this.register);
    this.router.post('/auth/login', this.login);
    this.router.post('/auth/logout', this.logout);
    this.router.get('/auth/me', requireUser, (_req, res) => {
      this.setUsageHeaders(res, res.locals.apiRequests);
      res.json(res.locals.user);
    });
    this.router.post('/classify', requireUser, this.classify);
    this.router.post('/demo/inference', requireUser, demo.infer);
    this.router.post('/demo/receipts', requireUser, demo.record);
    this.router.get('/usage/me', requireUser, async (_req, res) => {
      const summary = await store.usage(res.locals.user.id);
      this.setUsageHeaders(res, summary.requests);
      res.json(summary);
    });
    this.router.get('/classifications', requireCountedUser, async (_req, res) => res.json({ results: await store.history(res.locals.user.id) }));
    this.router.put('/classifications/:id', requireUser, this.changeClassification);
    this.router.delete('/classifications/:id', requireUser, this.changeClassification);
    this.router.get('/admin/dashboard', requireUser, async (_req, res) => {
      this.setUsageHeaders(res, res.locals.apiRequests);
      if (res.locals.user.role !== 'admin') { res.status(403).json({ error: labels.adminRequired }); return; }
      await this.endpointStats.flush();
      const dashboard = await store.dashboard();
      res.json({ ...dashboard, endpoints: this.endpointStats.mergeWithCatalog(dashboard.endpoints) });
    });
    this.router.use(ApiErrors.handler(503));
    this.legacyManagement.all('/admin/users/:id', requireUser);
    this.legacyManagement.patch('/admin/users/:id', async (req, res) => {
      const role = req.body?.role;
      if (res.locals.user.role !== 'admin') {
        this.setUsageHeaders(res, res.locals.apiRequests);
        res.status(403).json({ error: labels.adminRequired }); return;
      }
      if (role !== 'user' && role !== 'admin') {
        await this.recordUsage(req, res);
        res.status(400).json({ error: en.invalid }); return;
      }
      await this.manageUser(req, res, role);
    });
    this.legacyManagement.delete('/admin/users/:id', (req, res) => this.manageUser(req, res, 'delete'));
    this.legacyManagement.use(ApiErrors.handler(503));
  }

  static async open(database: PostgresInbox, classifier?: Classifier, env: NodeJS.ProcessEnv = process.env): Promise<PortalApi> {
    const store = await PostgresPortal.open(database);
    const api = new URL(env.RENDER_EXTERNAL_URL || env.PUBLIC_URL || `http://localhost:${env.PORT || 8000}`);
    const origins = new Set([api.origin]);
    if (api.origin === productionApi) origins.add(productionClient);
    if (env.CLIENT_ORIGIN || api.protocol === 'http:') {
      const client = env.CLIENT_ORIGIN || 'http://localhost:5173';
      const url = URL.parse(client);
      if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
        throw new Error(labels.configError);
      origins.add(url.origin);
    }
    const configuredKey = env.APP_JWT_SECRET?.trim();
    if (configuredKey && Buffer.byteLength(configuredKey) < 32) throw new Error(labels.configError);
    const key = configuredKey ? Buffer.from(configuredKey) : await store.signingKey();
    const auth = new PortalAuth(key, api.protocol === 'https:' || env.NODE_ENV === 'production');
    const adminEmail = env.INITIAL_ADMIN_EMAIL?.trim().toLowerCase() ?? '';
    const apiKey = env.TYPESAFE_API_KEY?.trim();
    const demo = new BrowserDemoApi(store, key, apiKey ? new TypeSafeJev(apiKey, env.TYPESAFE_BASE_URL?.trim() || undefined) : undefined);
    const portal = new PortalApi(store, auth, adminEmail, origins, demo, classifier);
    if (adminEmail && env.INITIAL_ADMIN_PASSWORD) await portal.bootstrapAdmin(env.INITIAL_ADMIN_PASSWORD);
    return portal;
  }

  close(): Promise<void> {
    return this.demo.retry.close();
  }

  private async bootstrapAdmin(password: string): Promise<void> {
    if (!PortalAuth.emailPattern.test(this.adminEmail) || !PortalAuth.validPassword(password)) throw new Error(labels.configError);
    const existing = await this.store.userByEmail(this.adminEmail);
    if (existing) {
      if (existing.role !== 'admin') console.error(labels.adminConflict);
      return;
    }
    await this.store.bootstrapAdmin(this.adminEmail, await PortalAuth.hash(password));
  }

  private browserAccess = (req: Request, res: Response, next: NextFunction) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.vary('Origin');
    const origin = req.get('origin');
    const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if ((origin && !this.origins.has(origin)) || (!origin && req.get('sec-fetch-site') === 'cross-site' && isMutating)) {
      res.status(403).json({ error: en.forbidden }); return;
    }
    if (origin) res.set({
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Expose-Headers': 'X-API-Usage-Count, X-API-Free-Limit, X-API-Limit-Exceeded',
      'Timing-Allow-Origin': origin,
    });
    if (req.method === 'OPTIONS') {
      res.set({ 'Access-Control-Allow-Methods': 'GET,HEAD,POST,PUT,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '600' });
      res.sendStatus(204); return;
    }
    next();
  };

  private register = async (req: Request, res: Response) => {
    const email = this.email(req);
    const password = req.body?.password;
    if (email.length > 254 || !PortalAuth.emailPattern.test(email) || !PortalAuth.validPassword(password)) {
      res.status(400).json({ error: en.invalidPassword }); return;
    }
    if (email === this.adminEmail) { res.status(409).json({ error: labels.duplicate }); return; }
    const session = this.auth.newSession();
    const user = await this.store.register(email, await PortalAuth.hash(password), session);
    if (!user) { res.status(409).json({ error: labels.duplicate }); return; }
    this.auth.setCookie(res, user.id, session);
    res.status(201).json(user);
  };

  private login = async (req: Request, res: Response) => {
    if (!this.allowAttempt(req.ip ?? '')) { res.status(429).json({ error: labels.attempts }); return; }
    const email = this.email(req);
    const password = req.body?.password;
    if (email.length > 254 || !PortalAuth.emailPattern.test(email) || !PortalAuth.validPassword(password)) {
      res.status(401).json({ error: labels.credentials }); return;
    }
    const user = await this.store.userByEmail(email);
    if (!user || !await PortalAuth.verify(password, user.password_hash)) {
      res.status(401).json({ error: labels.credentials }); return;
    }
    const session = this.auth.newSession();
    await this.store.startSession(user.id, session);
    this.auth.setCookie(res, user.id, session);
    res.json({ id: user.id, email: user.email, role: user.role });
  };

  private email(req: Request): string {
    return typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  }

  private allowAttempt(ip: string): boolean {
    const now = Date.now();
    if (now >= this.resetAttemptsAt) { this.attempts.clear(); this.resetAttemptsAt = now + 60000; }
    const count = (this.attempts.get(ip) ?? 0) + 1;
    this.attempts.set(ip, count);
    return count <= 10;
  }

  private authenticateWithUsage(usage: 'read' | 'count') {
    return async (req: Request, res: Response, next: NextFunction) => {
      const started = performance.now();
      const claims = this.auth.claims(req);
      // Express also dispatches HEAD to GET routes. Those header-only requests are free.
      const operation = usage === 'count' && req.method !== 'HEAD'
        ? { method: req.method, endpoint: '/v1' + req.route.path } : undefined;
      const session = claims && await this.store.authenticateSession(claims.sessionId, claims.userId, operation);
      res.append('Server-Timing', `session;dur=${(performance.now() - started).toFixed(1)}`);
      if (!session) { res.status(401).json({ error: en.unauthorized }); return; }
      res.locals.user = session.user;
      res.locals.apiRequests = session.apiRequests;
      if (usage === 'count') this.setUsageHeaders(res, session.apiRequests);
      next();
    };
  }

  private logout = async (req: Request, res: Response) => {
    const claims = this.auth.claims(req);
    if (claims) await this.store.endSession(claims.sessionId, claims.userId);
    this.auth.clearCookie(res); res.sendStatus(204);
  };

  private async recordUsage(req: Request, res: Response): Promise<void> {
    const total = await this.store.recordUserRequest(res.locals.user.id, req.method, '/v1' + req.route.path);
    this.setUsageHeaders(res, total);
  }

  private setUsageHeaders(res: Response, requests: number): void {
    const quota = buildUsageQuota(requests);
    res.set({
      'X-API-Usage-Count': String(quota.requests),
      'X-API-Free-Limit': String(quota.freeLimit),
      'X-API-Limit-Exceeded': String(quota.limitExceeded),
    });
  }

  private classify = async (req: Request, res: Response) => {
    const started = Date.now();
    const attempt: DemoAttempt = { id: randomUUID(), userId: res.locals.user.id, createdAt: new Date().toISOString(),
      durationMs: 0, endpoint: '/v1/classify', usageVersion: 2 };
    const input = readClassificationInput(req.body, attempt.createdAt);
    let status = input ? 503 : 400;
    let error = input ? en.classifierNotConfigured : en.invalidClassification;
    let probabilities;
    let decision;
    if (input && this.classifier) {
      try {
        probabilities = await this.classifier.classify(input, AbortSignal.timeout(10000));
        decision = new PriorityPolicy().decide(probabilities);
        status = 200;
      } catch { probabilities = undefined; status = 502; error = labels.providerError; }
    }
    attempt.durationMs = Date.now() - started;
    const outcome = probabilities ? { ...attempt, probabilities, model: jevModel, inputTokens: null, outputTokens: null } : attempt;
    const receipt = this.demo.receipt(outcome, status);
    if (decision) {
      res.json({ id: attempt.id, tier: decision.tier, score: Math.round(decision.score), model: jevModel,
        provider: 'Jev', durationMs: attempt.durationMs, receipt });
    } else {
      res.status(status).json({ error, receipt });
    }
    this.demo.retry.enqueue(receipt.inference, status);
  };

  private changeClassification = async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const validId = uuidPattern.test(id);
    const update = req.method === 'PUT' ? readClassificationUpdate(req.body) : undefined;
    const change: ClassificationChange | undefined = req.method === 'DELETE'
      ? { method: 'DELETE' }
      : update && { method: 'PUT', tier: update.tier };
    if (!validId || !change) {
      await this.recordUsage(req, res);
      res.status(400).json({ error: validId ? labels.invalidClassificationUpdate : en.invalid });
      return;
    }
    const result = await this.store.changeClassification(res.locals.user.id, id, change);
    this.setUsageHeaders(res, result.status === 403 ? res.locals.apiRequests : result.requests);
    switch (result.status) {
      case 403: res.status(403).json({ error: en.forbidden }); break;
      case 404: res.status(404).json({ error: labels.classificationNotFound }); break;
      case 204: res.sendStatus(204); break;
      case 200: res.json(result.record); break;
    }
  };

  private async manageUser(req: Request, res: Response, action: PortalRole | 'delete'): Promise<void> {
    const result = await this.store.manageUser(res.locals.user.id, String(req.params.id), action);
    this.setUsageHeaders(res, result.status === 403 ? res.locals.apiRequests : result.requests);
    if (result.status === 204) { res.sendStatus(204); return; }
    const errors = { 403: en.forbidden, 404: apiErrorText.accountNotFound, 409: apiErrorText.accountConflict };
    ApiErrors.send(res, result.status, errors[result.status]);
  }
}
