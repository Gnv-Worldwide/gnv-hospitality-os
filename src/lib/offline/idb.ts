export interface QueuedOfflineTx {
  clientTxId: string;
  type: 'pos_order' | 'customer_bill' | 'walk_in_reservation' | 'stock_wastage';
  label: string;
  createdAt: string;
  employeeName: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'syncing' | 'conflict' | 'rejected';
  errorMessage?: string;
}

const DB_NAME = 'hospitality_os_offline_v1';
const DB_VERSION = 1;
const QUEUE_STORE = 'pending_sync_queue';
const CACHE_STORE = 'authorized_cache';

function openOfflineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(QUEUE_STORE)) {
        db.createObjectStore(QUEUE_STORE, { keyPath: 'clientTxId' });
      }
      if (!db.objectStoreNames.contains(CACHE_STORE)) {
        db.createObjectStore(CACHE_STORE, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function enqueueOfflineTx(tx: QueuedOfflineTx): Promise<void> {
  const db = await openOfflineDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(QUEUE_STORE, 'readwrite');
    t.objectStore(QUEUE_STORE).put(tx);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

export async function listQueuedOfflineTxs(): Promise<QueuedOfflineTx[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve, reject) => {
      const t = db.transaction(QUEUE_STORE, 'readonly');
      const req = t.objectStore(QUEUE_STORE).getAll();
      req.onsuccess = () => resolve((req.result as QueuedOfflineTx[]) || []);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function removeQueuedOfflineTx(clientTxId: string): Promise<void> {
  const db = await openOfflineDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(QUEUE_STORE, 'readwrite');
    t.objectStore(QUEUE_STORE).delete(clientTxId);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

export async function updateQueuedOfflineTxStatus(
  clientTxId: string,
  status: QueuedOfflineTx['status'],
  errorMessage?: string
): Promise<void> {
  const db = await openOfflineDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(QUEUE_STORE, 'readwrite');
    const store = t.objectStore(QUEUE_STORE);
    const getReq = store.get(clientTxId);
    getReq.onsuccess = () => {
      const existing = getReq.result as QueuedOfflineTx | undefined;
      if (existing) {
        store.put({ ...existing, status, errorMessage });
      }
    };
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

export async function saveAuthorizedCache(key: string, data: unknown): Promise<void> {
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(CACHE_STORE, 'readwrite');
      t.objectStore(CACHE_STORE).put({ key, data, updatedAt: new Date().toISOString() });
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  } catch {
    // ignore cache failures
  }
}

export async function loadAuthorizedCache<T>(key: string): Promise<T | null> {
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve, reject) => {
      const t = db.transaction(CACHE_STORE, 'readonly');
      const req = t.objectStore(CACHE_STORE).get(key);
      req.onsuccess = () => resolve(req.result ? (req.result.data as T) : null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function syncPendingOfflineTxs(): Promise<{
  synced: number;
  conflicts: number;
  failed: number;
}> {
  const queued = await listQueuedOfflineTxs();
  const pending = queued.filter((q) => q.status === 'pending' || q.status === 'syncing');
  if (pending.length === 0) return { synced: 0, conflicts: 0, failed: 0 };

  const res = await fetch('/api/sync/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items: pending.map((p) => ({
        clientTxId: p.clientTxId,
        type: p.type,
        createdAt: p.createdAt,
        payload: p.payload,
      })),
    }),
  });

  if (!res.ok) {
    return { synced: 0, conflicts: 0, failed: pending.length };
  }

  const data = (await res.json()) as {
    results: Array<{
      clientTxId: string;
      status: 'committed' | 'deduplicated' | 'conflict' | 'rejected';
      error?: string;
    }>;
  };

  let synced = 0;
  let conflicts = 0;
  let failed = 0;

  for (const r of data.results || []) {
    if (r.status === 'committed' || r.status === 'deduplicated') {
      await removeQueuedOfflineTx(r.clientTxId);
      synced += 1;
    } else if (r.status === 'conflict') {
      await updateQueuedOfflineTxStatus(r.clientTxId, 'conflict', r.error);
      conflicts += 1;
    } else {
      await updateQueuedOfflineTxStatus(r.clientTxId, 'rejected', r.error);
      failed += 1;
    }
  }

  return { synced, conflicts, failed };
}
