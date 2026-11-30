// JSON returned to authenticated portal visitors.
import type { Probabilities, Tier } from './types.js';
import { PriorityPolicy } from './PriorityPolicy.js';

export type PortalRole = 'user' | 'admin';
export const validTiers: readonly Tier[] = ['Emergency', 'Urgent', 'Routine'];
export const freeApiCallLimit = 20;
export interface PortalUser { id: string; email: string; role: PortalRole }
export interface ClassificationUpdate { tier: Tier }
export interface ApiUsageQuota {
  requests: number;
  freeLimit: number;
  remainingFreeCalls: number;
  limitExceeded: boolean;
}
export interface PortalUsage extends ApiUsageQuota {
  warning: string | null;
  successful: number;
  lastRequest: string | null;
  netlifyCreditBalance: { remaining: string; checkedAt: string } | null;
}
export interface PortalDecision { id: string; tier: Tier; score: number; model: string; durationMs: number; provider: 'Jev' }
export interface PortalHistory { id: string; tier: Tier; score: number; model: string; createdAt: string }
export interface DemoAttempt {
  id: string;
  userId: string;
  createdAt: string;
  durationMs: number;
  usageVersion?: 2;
  endpoint?: '/v1/demo/inference' | '/v1/classify';
  status?: number;
}
export interface DemoInference extends DemoAttempt {
  model: string;
  probabilities: Probabilities;
  inputTokens: number | null;
  outputTokens: number | null;
}
export interface DemoReceipt { inference: DemoInference; signature: string }
export interface ClassificationReceipt { inference: DemoAttempt | DemoInference; signature: string }
export interface EndpointStat {
  method: string;
  endpoint: string;
  requests: number;
}
export interface PortalDashboard {
  localModel: { calls: number; emailsSummarized: number };
  users: (PortalUser & { createdAt: string; requests: number })[];
  endpoints: EndpointStat[];
}

export function demoHistoryEntry({ id, createdAt, model, probabilities }: DemoInference): PortalHistory {
  const { tier, score } = new PriorityPolicy().decide(probabilities);
  return { id, createdAt, model, tier, score: Math.round(score) };
}

export function readClassificationUpdate(body: unknown): ClassificationUpdate | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const { tier } = body as Record<string, unknown>;
  if (typeof tier !== 'string' || !validTiers.includes(tier as Tier)) return undefined;
  return { tier: tier as Tier };
}

export function buildUsageQuota(requests: number, freeLimit = freeApiCallLimit): ApiUsageQuota {
  const safeLimit = Number.isFinite(freeLimit) && freeLimit > 0 ? Math.trunc(freeLimit) : freeApiCallLimit;
  const safeRequests = Number.isFinite(requests) && requests > 0 ? Math.trunc(requests) : 0;
  return {
    requests: safeRequests,
    freeLimit: safeLimit,
    remainingFreeCalls: Math.max(0, safeLimit - safeRequests),
    limitExceeded: safeRequests >= safeLimit,
  };
}
