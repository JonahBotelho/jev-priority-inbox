// Retry saved outcome metadata independently of HTTP responses. Receipt IDs make concurrent retries safe.
import { en } from '../../locales/en.js';
import type { DemoAttempt, DemoInference } from '../../shared/portal.js';
import type { PostgresPortal } from '../infrastructure/PostgresPortal.js';

type Outcome = { attempt: DemoAttempt | DemoInference; status: number };

export class ClassificationRetry {
  private readonly pending = new Map<string, Outcome>();
  private timer?: ReturnType<typeof setTimeout>;
  private active?: Promise<void>;
  private retryMs = 1000;
  private closed = false;

  constructor(private readonly store: Pick<PostgresPortal, 'recordDemo'>) {}

  enqueue(attempt: DemoAttempt | DemoInference, status: number): void {
    if (this.closed) return;
    this.pending.set(attempt.id, { attempt, status });
    if (!this.active && !this.timer) this.schedule(0);
  }

  confirm(id: string): void {
    this.pending.delete(id);
    if (!this.pending.size && this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.retryMs = 1000;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    await this.active;
    // Browser-held signed receipts can recover remaining writes after a restart.
    this.pending.clear();
  }

  private schedule(waitMs: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.active = this.drain().then(failed => {
        this.active = undefined;
        if (!this.closed && this.pending.size) {
          this.schedule(failed ? this.retryMs : 0);
          this.retryMs = failed ? Math.min(this.retryMs * 2, 30000) : 1000;
        } else this.retryMs = 1000;
      });
    }, waitMs);
    this.timer.unref();
  }

  private async drain(): Promise<boolean> {
    let failed = false;
    for (const [id, outcome] of [...this.pending]) {
      if (this.closed) return failed;
      try {
        await this.store.recordDemo(outcome.attempt, outcome.status);
        this.confirm(id);
      } catch (error) {
        // Deleted accounts cannot receive history or usage. Other failures retain the receipt for retry.
        const constraint = (error as { constraint?: string })?.constraint;
        if (constraint === 'api_usage_user_id_fkey' || constraint === 'api_user_endpoint_stats_user_id_fkey') this.confirm(id);
        else {
          failed = true;
          if (this.retryMs === 1000) console.error(en.databaseUnavailable);
        }
      }
    }
    return failed;
  }
}
