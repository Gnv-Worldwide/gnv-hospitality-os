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

export interface SyncedOfflineRecord {
  clientTxId: string;
  label: string;
  type: QueuedOfflineTx['type'];
  status: 'committed' | 'deduplicated';
  reference?: string;
  syncedAt: string;
}

const DB_NAME = 'hospitality_os_offline_v1';
const DB_VERSION = 2;
const QUEUE_STORE = 'pending_sync_queue';
const CACHE_STORE = 'authorized_cache';
const SYNCED_STORE = 'synced_history';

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
      if (!db.objectStoreNames.contains(SYNCED_STORE)) {
        db.createObjectStore(SYNCED_STORE, { keyPath: 'clientTxId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function requestBackgroundSync(): void {
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    navigator.serviceWorker.ready
      .then((reg) => {
        const syncReg = reg as ServiceWorkerRegistration & { sync?: { register: (tag: string) => Promise<void> } };
        return syncReg.sync?.register('hos-sync-queue');
      })
      .catch(() => undefined);
  }
}

export async function enqueueOfflineTx(tx: QueuedOfflineTx): Promise<void> {
  const db = await openOfflineDb();
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction(QUEUE_STORE, 'readwrite');
    t.objectStore(QUEUE_STORE).put(tx);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
  requestBackgroundSync();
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

export async function listSyncedOfflineHistory(): Promise<SyncedOfflineRecord[]> {
  try {
    const db = await openOfflineDb();
    if (!db.objectStoreNames.contains(SYNCED_STORE)) return [];
    return await new Promise((resolve, reject) => {
      const t = db.transaction(SYNCED_STORE, 'readonly');
      const req = t.objectStore(SYNCED_STORE).getAll();
      req.onsuccess = () => {
        const list = (req.result as SyncedOfflineRecord[]) || [];
        list.sort((a, b) => (b.syncedAt || '').localeCompare(a.syncedAt || ''));
        resolve(list.slice(0, 20));
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

async function saveSyncedRecord(rec: SyncedOfflineRecord): Promise<void> {
  try {
    const db = await openOfflineDb();
    if (!db.objectStoreNames.contains(SYNCED_STORE)) return;
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(SYNCED_STORE, 'readwrite');
      t.objectStore(SYNCED_STORE).put(rec);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  } catch {
    // ignore history failure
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

export async function retryQueuedOfflineTx(clientTxId: string) {
  await updateQueuedOfflineTxStatus(clientTxId, 'pending', undefined);
  return syncPendingOfflineTxs();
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

export async function clearSensitiveOfflineCache(): Promise<void> {
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const stores = db.objectStoreNames.contains(SYNCED_STORE) ? [CACHE_STORE, SYNCED_STORE] : [CACHE_STORE];
      const t = db.transaction(stores, 'readwrite');
      t.objectStore(CACHE_STORE).clear();
      if (db.objectStoreNames.contains(SYNCED_STORE)) {
        t.objectStore(SYNCED_STORE).clear();
      }
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  } catch {
    // ignore
  }
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    navigator.serviceWorker.controller?.postMessage({ type: 'CLEAR_SENSITIVE_CACHE' });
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

  const metaById = new Map(pending.map((p) => [p.clientTxId, p]));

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
      reference?: string;
      error?: string;
    }>;
  };

  let synced = 0;
  let conflicts = 0;
  let failed = 0;

  for (const r of data.results || []) {
    if (r.status === 'committed' || r.status === 'deduplicated') {
      const orig = metaById.get(r.clientTxId);
      if (orig) {
        await saveSyncedRecord({
          clientTxId: r.clientTxId,
          label: orig.label,
          type: orig.type,
          status: r.status,
          reference: r.reference,
          syncedAt: new Date().toISOString(),
        });
      }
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
