// Portal accounts, revocable sessions and per-user classification receipts in the existing Neon database.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import { buildUsageQuota, demoHistoryEntry, type ClassificationUpdate, type DemoAttempt, type DemoInference, type EndpointStat, type PortalDashboard, type PortalHistory,
  type PortalRole, type PortalUsage, type PortalUser } from '../../shared/portal.js';
import { portalText } from '../../locales/portal.js';
import type { PostgresInbox } from './PostgresInbox.js';

export interface PortalSession { id: string; expiresAt: Date }
export interface AuthenticatedSession { user: PortalUser; apiRequests: number }
export type ClassificationChange = ({ method: 'PUT' } & ClassificationUpdate) | { method: 'DELETE' };
type ClassificationResult = { status: 403 } | { status: 404 | 204; requests: number }
  | { status: 200; requests: number; record: PortalHistory };
type ManagementResult = { status: 403 } | { status: 204 | 404 | 409; requests: number };
interface StoredUser extends PortalUser { password_hash: string }
interface StoredUsageRow {
  requests: number;
  successful: number;
  lastRequest: string | null;
  netlifyCreditBalance: { remaining: string; checkedAt: string } | null;
}

export class PostgresPortal {
  private constructor(private readonly database: PostgresInbox) {}

  static async open(database: PostgresInbox): Promise<PostgresPortal> {
    const schema = await readFile(new URL('../../../db/portal.sql', import.meta.url), 'utf8');
    await database.transaction(client => client.query(schema));
    return new PostgresPortal(database);
  }

  async signingKey(): Promise<Buffer> {
    return this.database.transaction(async client => {
      await client.query('INSERT INTO app_portal_signing_key VALUES(true,$1) ON CONFLICT DO NOTHING', [randomBytes(32)]);
      const { rows } = await client.query<{ key_bytes: Buffer }>('SELECT key_bytes FROM app_portal_signing_key WHERE singleton');
      return rows[0].key_bytes;
    });
  }

  async userByEmail(email: string): Promise<StoredUser | undefined> {
    const result = await this.database.pool.query<StoredUser>('SELECT id,email,role,password_hash FROM app_users WHERE email=$1', [email]);
    return result.rows[0];
  }

  async bootstrapAdmin(email: string, hash: string): Promise<void> {
    // An email collision cannot promote an existing registration or change its password.
    await this.database.pool.query(`INSERT INTO app_users (id,email,password_hash,role) VALUES ($1,$2,$3,'admin')
      ON CONFLICT (email) DO NOTHING`, [randomUUID(), email, hash]);
  }

  async register(email: string, hash: string, session: PortalSession): Promise<PortalUser | undefined> {
    return this.database.transaction(async client => {
      const { rows } = await client.query<PortalUser>(`INSERT INTO app_users (id,email,password_hash) VALUES ($1,$2,$3)
        ON CONFLICT (email) DO NOTHING RETURNING id,email,role`, [randomUUID(), email, hash]);
      if (rows[0]) await client.query('INSERT INTO app_sessions (id,user_id,expires_at) VALUES ($1,$2,$3)', [session.id, rows[0].id, session.expiresAt]);
      return rows[0];
    });
  }

  async startSession(userId: string, session: PortalSession): Promise<void> {
    await this.database.pool.query(`WITH expired AS (DELETE FROM app_sessions WHERE expires_at <= now())
      INSERT INTO app_sessions (id,user_id,expires_at) VALUES ($1,$2,$3)`, [session.id, userId, session.expiresAt]);
  }

  async authenticateSession(
    sessionId: string, userId: string, countedOperation?: Pick<EndpointStat, 'method' | 'endpoint'>,
  ): Promise<AuthenticatedSession | undefined> {
    // Only a matching live session can charge the account. The query resolves after its implicit commit.
    const { rows } = await this.database.pool.query<PortalUser & { apiRequests: number }>(
      `SELECT u.id,u.email,u.role,
         CASE WHEN $3::text IS NULL THEN
           COALESCE((SELECT SUM(requests)::int FROM api_user_endpoint_stats
             WHERE user_id=u.id AND NOT (method='GET' AND endpoint='/v1/usage/me')), 0)
         ELSE portal_record_user_request(u.id, $3, $4) END AS "apiRequests"
       FROM app_sessions s
       JOIN app_users u ON u.id=s.user_id WHERE s.id=$1 AND u.id=$2 AND s.expires_at > now()`,
      [sessionId, userId, countedOperation?.method ?? null, countedOperation?.endpoint ?? null],
    );
    if (!rows[0]) return undefined;
    const { apiRequests, ...user } = rows[0];
    return { user, apiRequests };
  }

  async endSession(sessionId: string, userId: string): Promise<void> {
    await this.database.pool.query('DELETE FROM app_sessions WHERE id=$1 AND user_id=$2', [sessionId, userId]);
  }

  async recordDemo(attempt: DemoAttempt | DemoInference, status: number): Promise<number> {
    const { id, userId, createdAt, durationMs } = attempt;
    const inference = 'probabilities' in attempt ? attempt : undefined;
    const decision = inference && demoHistoryEntry(inference);
    const endpoint = attempt.endpoint ?? '/v1/demo/inference';
    return this.withUserUsage(userId, async client => {
      const inserted = await client.query(`INSERT INTO api_usage
        (id,user_id,endpoint,created_at,duration_ms,status,tier,score,model,input_tokens,output_tokens)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [id, userId, endpoint, createdAt, durationMs, status, decision?.tier, decision?.score, decision?.model,
        inference?.inputTokens, inference?.outputTokens]);
      // Historical receipts were counted by their original request. New receipts count once with their history row.
      if (inserted.rowCount && attempt.usageVersion === 2) {
        return this.incrementUserRequests(client, userId, 'POST', endpoint);
      }
      const { rows: [total] } = await client.query<{ requests: number }>(
        `SELECT COALESCE(SUM(requests), 0)::int AS requests FROM api_user_endpoint_stats
         WHERE user_id=$1 AND NOT (method='GET' AND endpoint='/v1/usage/me')`, [userId],
      );
      return total.requests;
    });
  }

  async usage(userId: string): Promise<PortalUsage> {
    const { rows } = await this.withUserUsage(userId, client => client.query<StoredUsageRow>(
      `SELECT
         COALESCE((SELECT SUM(requests)::int FROM api_user_endpoint_stats
           WHERE user_id=$1 AND NOT (method='GET' AND endpoint='/v1/usage/me')), 0) AS requests,
         (count(*) FILTER (WHERE status BETWEEN 200 AND 299))::int AS successful,
         GREATEST(
           max(created_at),
           (SELECT max(last_requested_at) FROM api_user_endpoint_stats
             WHERE user_id=$1 AND NOT (method='GET' AND endpoint='/v1/usage/me'))
         ) AS "lastRequest",
         (SELECT json_build_object('remaining', trim_scale(remaining_credits)::text, 'checkedAt', checked_at)
            FROM netlify_credit_checks ORDER BY checked_at DESC LIMIT 1) AS "netlifyCreditBalance"
       FROM api_usage WHERE user_id=$1`,
      [userId],
    ));
    const row = rows[0];
    const quota = buildUsageQuota(row.requests);
    return {
      ...quota,
      warning: quota.limitExceeded ? portalText.freeLimitWarning : null,
      successful: row.successful,
      lastRequest: row.lastRequest,
      netlifyCreditBalance: row.netlifyCreditBalance,
    };
  }

  async history(userId: string): Promise<PortalHistory[]> {
    const { rows } = await this.database.pool.query<PortalHistory>(`SELECT id,tier,score,model,created_at AS "createdAt"
      FROM api_usage WHERE user_id=$1 AND tier IS NOT NULL AND deleted_at IS NULL ORDER BY created_at DESC,id LIMIT 50`, [userId]);
    return rows;
  }

  async changeClassification(userId: string, id: string, change: ClassificationChange): Promise<ClassificationResult> {
    return this.withUserUsage(userId, async client => {
      const { rows: [existing] } = await client.query<{ user_id: string }>(
        'SELECT user_id FROM api_usage WHERE id=$1 AND tier IS NOT NULL AND deleted_at IS NULL FOR UPDATE',
        [id],
      );
      if (existing && existing.user_id !== userId) return { status: 403 };
      const requests = await this.incrementUserRequests(client, userId, change.method, '/v1/classifications/:id');
      if (!existing) return { status: 404, requests };
      if (change.method === 'DELETE') {
        await client.query('UPDATE api_usage SET deleted_at=now() WHERE id=$1 AND user_id=$2', [id, userId]);
        return { status: 204, requests };
      }
      const { rows: [record] } = await client.query<PortalHistory>(
        `UPDATE api_usage SET tier=$3
         WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL
         RETURNING id,tier,score,model,created_at AS "createdAt"`,
        [id, userId, change.tier],
      );
      return { status: 200, record, requests };
    });
  }

  async recordEndpointHit(method: string, endpoint: string): Promise<void> {
    await this.database.pool.query(`INSERT INTO api_endpoint_stats (method, endpoint, requests, last_requested_at)
       VALUES ($1, $2, 1, now())
       ON CONFLICT (method, endpoint)
       DO UPDATE SET requests = api_endpoint_stats.requests + 1, last_requested_at = now()`, [method, endpoint]);
  }

  recordUserRequest(userId: string, method: string, endpoint: string): Promise<number> {
    return this.incrementUserRequests(this.database.pool, userId, method, endpoint);
  }

  private withUserUsage<T>(userId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    // Serialize this account's usage reads and writes across API instances, without holding a lock during inference.
    return this.database.transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(734182005, hashtext($1))', [userId]);
      return work(client);
    });
  }

  private async incrementUserRequests(
    client: Pick<PoolClient, 'query'>, userId: string, method: string, endpoint: string,
  ): Promise<number> {
    const { rows: [total] } = await client.query<{ requests: number }>(
      'SELECT portal_record_user_request($1, $2, $3) AS requests', [userId, method, endpoint],
    );
    return total.requests;
  }

  async dashboard(): Promise<PortalDashboard> {
    const [{ rows: users }, { rows: endpoints }, { rows: [localModel] }] = await Promise.all([
      this.database.pool.query<PortalDashboard['users'][number]>(`SELECT u.id,u.email,u.role,u.created_at AS "createdAt",
        COALESCE(SUM(s.requests), 0)::int AS requests FROM app_users u
        LEFT JOIN api_user_endpoint_stats s ON s.user_id=u.id AND NOT (s.method='GET' AND s.endpoint='/v1/usage/me')
        GROUP BY u.id ORDER BY u.created_at DESC,u.id`),
      this.database.pool.query<EndpointStat>(`SELECT method, endpoint, requests
        FROM api_endpoint_stats
        ORDER BY requests DESC, endpoint ASC, method ASC`),
      this.database.pool.query<PortalDashboard['localModel']>(`SELECT
        (SELECT COALESCE(SUM(calls),0)::float8 FROM jev_summary_worker_usage) AS calls,
        (SELECT COUNT(*)::float8 FROM jev_priority_messages WHERE summary IS NOT NULL) AS "emailsSummarized"`),
    ]);
    return { users, endpoints, localModel };
  }

  // The archived connected application also supported account management.
  // Serialize its mutations so concurrent requests cannot remove the last administrator.
  async manageUser(actor: string, target: string, action: PortalRole | 'delete'): Promise<ManagementResult> {
    return this.withUserUsage(actor, async client => {
      await client.query('SELECT pg_advisory_xact_lock(734182005, 3)');
      const { rows: [current] } = await client.query('SELECT role FROM app_users WHERE id=$1', [actor]);
      if (current?.role !== 'admin') return { status: 403 };
      const method = action === 'delete' ? 'DELETE' : 'PATCH';
      const requests = await this.incrementUserRequests(client, actor, method, '/v1/admin/users/:id');
      const { rows: [user] } = await client.query('SELECT role FROM app_users WHERE id::text=$1 FOR UPDATE', [target]);
      if (!user) return { status: 404, requests };
      if (action === 'delete' && actor === target) return { status: 409, requests };
      if (user.role === 'admin' && action !== 'admin') {
        const { rows: [admins] } = await client.query("SELECT count(*)::int AS count FROM app_users WHERE role='admin'");
        if (admins.count < 2) return { status: 409, requests };
      }
      if (action === 'delete') await client.query('DELETE FROM app_users WHERE id=$1', [target]);
      else await client.query('UPDATE app_users SET role=$2 WHERE id=$1', [target, action]);
      return { status: 204, requests };
    });
  }
}
