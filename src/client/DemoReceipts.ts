// Keep only signed result metadata until the API confirms it. Each tab can retry independently.
import { demoHistoryEntry, type ClassificationReceipt } from '../shared/portal.js';
import { InboxApi } from './InboxApi.js';

export interface ReceiptSyncResult {
  ok: boolean;
  confirmedIds: string[];
}

export class DemoReceipts {
  private readonly prefix: string;
  private readonly pending = new Map<string, ClassificationReceipt>();
  private syncing?: Promise<ReceiptSyncResult>;

  constructor(userId: string) {
    this.prefix = `jev.demo.${userId}.`;
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(this.prefix)) continue;
        try {
          const receipt: ClassificationReceipt = JSON.parse(localStorage.getItem(key) ?? 'null');
          const { id, createdAt } = receipt.inference;
          if ('probabilities' in receipt.inference) {
            if (typeof receipt.inference.model !== 'string') continue;
            demoHistoryEntry(receipt.inference);
          } else if (![400, 502, 503].includes(receipt.inference.status ?? 0)) continue;
          if (receipt.inference.userId === userId && key === this.prefix + id
            && Number.isFinite(Date.parse(createdAt)) && typeof receipt.signature === 'string') this.pending.set(id, receipt);
        } catch { /* Skip incomplete local records. Saved history still comes from the API. */ }
      }
    } catch { /* Storage can be unavailable in private browsing. Keep this tab's receipts in memory. */ }
  }

  get history() {
    return Array.from(this.pending.values()).flatMap(receipt =>
      'probabilities' in receipt.inference ? [demoHistoryEntry(receipt.inference)] : []);
  }

  get size(): number { return this.pending.size; }

  add(receipt: ClassificationReceipt): void {
    const { id } = receipt.inference;
    this.pending.set(id, receipt);
    try { localStorage.setItem(this.prefix + id, JSON.stringify(receipt)); }
    catch { /* The relay also saves its copy if this tab closes. */ }
  }

  has(id: string): boolean {
    return this.pending.has(id);
  }

  discard(id: string): void {
    this.pending.delete(id);
    try { localStorage.removeItem(this.prefix + id); }
    catch { /* Storage can be unavailable in private browsing. */ }
  }

  sync(): Promise<ReceiptSyncResult> {
    if (!this.pending.size) return Promise.resolve({ ok: true, confirmedIds: [] });
    return this.syncing ??= this.deliverPending().finally(() => { this.syncing = undefined; });
  }

  private async deliverPending(): Promise<ReceiptSyncResult> {
    const confirmedIds: string[] = [];
    // Iterating the map also picks up submissions made while an earlier receipt is in flight.
    for (const [id, receipt] of this.pending) {
      try {
        await InboxApi.request('/demo/receipts', 'POST', receipt, AbortSignal.timeout(15000));
        this.pending.delete(id);
        confirmedIds.push(id);
        try { localStorage.removeItem(this.prefix + id); } catch { /* Replays are idempotent. */ }
      } catch { /* Retry the receipt on reconnect, reload or an explicit retry. */ }
    }
    return { ok: this.pending.size === 0, confirmedIds };
  }
}
