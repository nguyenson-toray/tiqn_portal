/**
 * Offline-first request queue for payslip response endpoints (§10.4, §5 hàng đợi).
 * Stored in Zalo storage per account. Retains items on network/5xx errors;
 * removes on ok:true, NOT_FOUND, VALIDATION, FEATURE_DISABLED.
 */
import { getStorage, setStorage, removeStorage } from "zmp-sdk/apis";
import { ApiException, NetworkError } from "@/api/client";
import * as api from "@/api/endpoints";
import { removeCachedPayslip } from "@/utils/payslipCache";

const STORAGE_KEY = "request_queue";

export type QueueEndpoint = "confirm_payslip" | "ask_payslip_question" | "mark_payslip_viewed";

export interface QueueItem {
  id: string; // client_request_id
  endpoint: QueueEndpoint;
  params: Record<string, any>;
  created_at: string; // ISO string of when enqueued
}

interface QueueStore {
  items: QueueItem[];
}

let memQueue: QueueStore = { items: [] };
let processing = false;

// --- Persistence ---

async function load(): Promise<void> {
  try {
    const stored = await getStorage({ keys: [STORAGE_KEY] });
    const raw = stored?.[STORAGE_KEY] as QueueStore | undefined;
    if (raw?.items) memQueue = raw;
  } catch {
    // Storage unavailable — memory only
  }
}

async function persist(): Promise<void> {
  try {
    await setStorage({ data: { [STORAGE_KEY]: memQueue } });
  } catch {
    // Ignore
  }
}

// --- Public API ---

/** Load queue from Zalo storage. Call once on app init. */
export async function loadRequestQueue(): Promise<void> {
  await load();
}

/** Clear entire queue (logout / account change / SESSION_INVALID). */
export async function clearRequestQueue(): Promise<void> {
  memQueue = { items: [] };
  try {
    await removeStorage({ keys: [STORAGE_KEY] });
  } catch {
    // Ignore
  }
}

/** Add item to queue and persist. Returns the queue item. */
export async function enqueue(
  endpoint: QueueEndpoint,
  params: Record<string, any>,
  clientRequestId: string,
): Promise<QueueItem> {
  // Deduplicate by client_request_id
  if (memQueue.items.some((i) => i.id === clientRequestId)) {
    return memQueue.items.find((i) => i.id === clientRequestId)!;
  }
  const item: QueueItem = {
    id: clientRequestId,
    endpoint,
    params,
    created_at: new Date().toISOString(),
  };
  memQueue.items.push(item);
  await persist();
  return item;
}

/** Remove a specific item from queue. */
export async function dequeue(clientRequestId: string): Promise<void> {
  memQueue.items = memQueue.items.filter((i) => i.id !== clientRequestId);
  await persist();
}

/** Get pending queue items count. */
export function queueSize(): number {
  return memQueue.items.length;
}

/** Should we remove from queue on this error? */
function isTerminalError(err: unknown): boolean {
  if (err instanceof ApiException) {
    const code = err.code;
    return code === "NOT_FOUND" || code === "VALIDATION" || code === "FEATURE_DISABLED";
  }
  return false;
}

/** Execute a single queue item. Returns true if item should be removed. */
async function executeItem(item: QueueItem): Promise<{ remove: boolean; payslipUpdated?: string }> {
  try {
    switch (item.endpoint) {
      case "confirm_payslip":
        await api.confirmPayslip(item.params as any);
        break;
      case "ask_payslip_question":
        await api.askPayslipQuestion(item.params as any);
        break;
      case "mark_payslip_viewed":
        const result = await api.markPayslipViewed(item.params as any);
        if (!result.recorded && result.reason === "PAYSLIP_UPDATED") {
          return { remove: true, payslipUpdated: item.params.period };
        }
        break;
    }
    return { remove: true };
  } catch (err) {
    if (isTerminalError(err)) {
      // Check PAYSLIP_UPDATED reason
      if (err instanceof ApiException && err.code === "VALIDATION") {
        const reason = err.details?.reason;
        if (reason === "PAYSLIP_UPDATED") {
          return { remove: true, payslipUpdated: item.params.period };
        }
      }
      return { remove: true };
    }
    // Network error, RATE_LIMITED, 5xx → keep in queue
    return { remove: false };
  }
}

/**
 * Process all pending queue items. Called on:
 * - App open (layout mount)
 * - Payslip screen open
 * - Network restored
 *
 * @param onPayslipUpdated - callback when a period needs reload (PAYSLIP_UPDATED)
 */
export async function processQueue(
  onPayslipUpdated?: (period: string) => void,
): Promise<void> {
  if (processing || memQueue.items.length === 0) return;
  processing = true;

  try {
    // Process a snapshot — new items added during processing will be handled next time
    const snapshot = [...memQueue.items];
    for (const item of snapshot) {
      const { remove, payslipUpdated } = await executeItem(item);
      if (remove) {
        memQueue.items = memQueue.items.filter((i) => i.id !== item.id);
      }
      if (payslipUpdated) {
        await removeCachedPayslip(payslipUpdated);
        onPayslipUpdated?.(payslipUpdated);
      }
    }
    await persist();
  } finally {
    processing = false;
  }
}

/** Format current time as "YYYY-MM-DD HH:MM:SS" for server params. */
export function nowTimestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
