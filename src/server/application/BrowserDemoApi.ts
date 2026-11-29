// The relay returns Jev's probabilities immediately. Signed receipts allow safe, independent history writes.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { en } from '../../locales/en.js';
import { portalText as labels } from '../../locales/portal.js';
import { readClassificationInput } from '../../shared/jev.js';
import { buildUsageQuota, type DemoAttempt, type DemoInference, type ClassificationReceipt } from '../../shared/portal.js';
import type { TypeSafeJev } from '../adapters/TypeSafeJev.js';
import type { PostgresPortal } from '../infrastructure/PostgresPortal.js';
import { ClassificationRetry } from './ClassificationRetry.js';

export class BrowserDemoApi {
  readonly retry: ClassificationRetry;

  constructor(private readonly store: PostgresPortal, private readonly signingKey: Buffer,
    private readonly jev?: TypeSafeJev) {
    this.retry = new ClassificationRetry(store);
  }

  infer = async (req: Request, res: Response) => {
    const createdAt = new Date();
    const started = performance.now();
    const attempt: DemoAttempt = { id: randomUUID(), userId: res.locals.user.id, createdAt: createdAt.toISOString(),
      durationMs: 0, endpoint: '/v1/demo/inference', usageVersion: 2 };
    const input = readClassificationInput({ subject: req.body?.subject, text: req.body?.text }, createdAt.toISOString());
    if (!input) { this.respond(res, attempt, 400, en.invalidClassification); return; }
    let output;
    if (this.jev) {
      try { output = await this.jev.infer(input, AbortSignal.timeout(10000)); }
      catch { /* A provider failure is a counted attempt. Its diagnostic can contain private input. */ }
    }
    const durationMs = Math.round(performance.now() - started);
    if (this.jev) res.append('Server-Timing', `jev;dur=${durationMs}`);
    attempt.durationMs = durationMs;
    const inference = output && { ...attempt, ...output };
    if (inference) this.respond(res, inference, 200);
    else if (this.jev) this.respond(res, attempt, 502, labels.providerError);
    else this.respond(res, attempt, 503, en.classifierNotConfigured);
  };

  record = async (req: Request, res: Response) => {
    const { inference, signature } = req.body ?? {};
    if (inference?.userId !== res.locals.user.id || typeof signature !== 'string'
      || Buffer.byteLength(signature) !== 43 || !timingSafeEqual(Buffer.from(this.signature(inference)), Buffer.from(signature))) {
      res.status(400).json({ error: en.invalid }); return;
    }
    const requests = await this.store.recordDemo(inference, inference.status ?? 200);
    this.retry.confirm(inference.id);
    const quota = buildUsageQuota(requests);
    res.set({ 'X-API-Usage-Count': String(quota.requests), 'X-API-Free-Limit': String(quota.freeLimit),
      'X-API-Limit-Exceeded': String(quota.limitExceeded) });
    res.sendStatus(204);
  };

  receipt(attempt: DemoAttempt | DemoInference, status: number): ClassificationReceipt {
    const inference = { ...attempt, status };
    return { inference, signature: this.signature(inference) };
  }

  private respond(res: Response, attempt: DemoAttempt | DemoInference, status: number, error?: string): void {
    const receipt = this.receipt(attempt, status);
    res.status(status).json(error ? { error, receipt } : receipt);
    this.retry.enqueue(receipt.inference, status);
  }

  private signature(inference: DemoAttempt | DemoInference): string {
    return createHmac('sha256', this.signingKey).update('jev-demo-receipt-v1\0').update(JSON.stringify(inference)).digest('base64url');
  }
}
