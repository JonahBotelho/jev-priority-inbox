// Private, lease-based handoff to the outbound mini PC worker.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import express, { type Express, type RequestHandler } from 'express';
import type { Pool } from 'pg';
import { en } from '../../locales/en.js';
import { apiErrorText } from '../../locales/apiErrors.js';
import { MessagePreparation } from '../application/MessagePreparation.js';
import { ApiErrors } from './ApiErrors.js';

export class SummaryWorkerApi {
  private readonly preparation = new MessagePreparation();
  constructor(private readonly pool: Pool, private readonly secret: string) {}

  static mount(app: Express, worker?: SummaryWorkerApi) {
    const authorize: RequestHandler = (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      if (!worker || !worker.authorized(req.get('Authorization') ?? '')) {
        ApiErrors.send(res, 401, en.unauthorized);
        return;
      }
      next();
    };
    const recordUsage: RequestHandler = async (req, res, next) => {
      const usage = req.body?.usage;
      if (usage !== undefined) {
        if (!SummaryWorkerApi.validClaim(usage?.worker) || !Number.isSafeInteger(usage.calls) || usage.calls < 0) {
          ApiErrors.send(res, 400, en.invalid);
          return;
        }
        // An offline worker retries its cumulative count. Older reports cannot roll it back.
        await worker!.pool.query(`INSERT INTO jev_summary_worker_usage(worker,calls) VALUES($1,$2)
          ON CONFLICT(worker) DO UPDATE SET calls=EXCLUDED.calls WHERE jev_summary_worker_usage.calls < EXCLUDED.calls`,
        [usage.worker, usage.calls]);
      }
      next();
    };
    app.post('/v1/summary-jobs/claim', authorize, express.json({ limit: '1kb' }), recordUsage, async (_req, res) => {
      const job = await worker!.claim();
      if (job) res.json(job);
      else res.sendStatus(204);
    });
    app.post('/v1/summary-jobs/renew', authorize, express.json({ limit: '1kb' }), async (req, res) => {
      const claim = req.body?.claim;
      if (!SummaryWorkerApi.validClaim(claim)) { ApiErrors.send(res, 400, en.invalid); return; }
      const { rowCount } = await worker!.pool.query(`UPDATE jev_priority_messages
        SET summary_lease_until=now()+interval '3 minutes'
        WHERE summary_claim=$1 AND summary_lease_until > now() AND summary_expires_at > now() AND NOT handled`, [claim]);
      if (rowCount) res.sendStatus(204);
      else ApiErrors.send(res, 409, apiErrorText.expiredSummaryClaim);
    });
    app.post('/v1/summary-jobs/complete', authorize, express.json({ limit: '8kb' }), recordUsage, async (req, res) => {
      const { claim, summary } = req.body ?? {};
      if (!SummaryWorkerApi.validClaim(claim)
        || typeof summary !== 'string' || summary.length > 600) {
        ApiErrors.send(res, 400, en.invalid);
        return;
      }
      const clean = worker!.preparation.clean(summary).replace(/\s+/g, ' ').trim();
      if (!clean) { ApiErrors.send(res, 400, en.invalid); return; }
      if (await worker!.complete(claim, clean)) res.sendStatus(204);
      else ApiErrors.send(res, 409, apiErrorText.expiredSummaryClaim);
    });
  }

  private authorized(header: string) {
    const digest = (value: string) => createHash('sha256').update(value).digest();
    return timingSafeEqual(digest(header), digest('Bearer ' + this.secret));
  }

  private static validClaim(value: unknown): value is string {
    return typeof value === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
  }

  private async claim() {
    const { rows } = await this.pool.query(`WITH next AS (
      SELECT id FROM jev_priority_messages WHERE summary_input IS NOT NULL AND NOT handled
        AND summary_expires_at > now() AND (summary_lease_until IS NULL OR summary_lease_until <= now())
      ORDER BY summary_expires_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
      UPDATE jev_priority_messages m SET summary_claim=$1, summary_lease_until=now()+interval '3 minutes'
      FROM next WHERE m.id=next.id RETURNING summary_claim AS claim,subject,summary_input AS text`, [randomUUID()]);
    return rows[0];
  }

  private async complete(claim: string, summary: string) {
    const { rowCount } = await this.pool.query(`UPDATE jev_priority_messages SET summary=$2,
      summary_input=NULL, summary_claim=NULL, summary_expires_at=NULL, summary_lease_until=NULL
      WHERE summary_claim=$1 AND summary_expires_at > now() AND summary_lease_until > now() AND NOT handled`, [claim, summary]);
    return rowCount === 1;
  }

  static async clearExpired(pool: Pool) {
    await pool.query(`UPDATE jev_priority_messages SET summary_input=NULL, summary_claim=NULL,
      summary_expires_at=NULL, summary_lease_until=NULL WHERE summary_input IS NOT NULL AND summary_expires_at <= now()`);
  }
}
