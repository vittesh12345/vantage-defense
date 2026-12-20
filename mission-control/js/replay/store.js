/* Imported telemetry stays in this browser: one dataset at a time, in
   IndexedDB (the normalized rows, the file name and the chosen hardware
   profiles; never the raw file). Nothing is sent anywhere. Export writes a
   JSON file the importer reads back; Delete removes it. When IndexedDB is
   unavailable (private windows in some browsers), the dataset lives only as
   long as the page, and the panel says so. */

const DB = 'vantage-replay';
const STORE = 'datasets';
const KEY = 'current';

function open() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB unavailable')); return; }
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB failed'));
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
}

async function tx(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('aborted'));
    });
  } finally { db.close(); }
}

export async function loadSaved() {
  try { return (await tx('readonly', (s) => s.get(KEY))) || null; } catch { return null; }
}

/* Returns true when saved, false when this browser cannot keep it. */
export async function save(rec) {
  try { await tx('readwrite', (s) => s.put(rec, KEY)); return true; } catch { return false; }
}

export async function remove() {
  try { await tx('readwrite', (s) => s.delete(KEY)); return true; } catch { return false; }
}
