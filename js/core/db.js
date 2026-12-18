export const DB_NAME = 'jedidiah_v1';
export const DB_VERSION = 1;

export const SYNCABLE_STORES = new Set([
  'exams',
  'questions',
  'attempts',
  'bookmarks',
  'tracks',
  'syllabus',
  'sessions',
  'mistakes',
  'formulas',
  'insights'
]);

const SCHEMA = [
  { name: 'profiles', keyPath: 'id', indexes: [] },
  { name: 'slots', keyPath: 'id', indexes: [['profileId', 'profileId'], ['start', 'start']] },
  { name: 'exams', keyPath: 'id', indexes: [['track', 'track'], ['updatedAt', 'updatedAt']] },
  { name: 'questions', keyPath: 'id', indexes: [['examId', 'examId'], ['topic', 'topic']] },
  { name: 'diagrams', keyPath: 'id', indexes: [['examId', 'examId']] },
  { name: 'attempts', keyPath: 'id', indexes: [['examId', 'examId'], ['submittedAt', 'submittedAt']] },
  { name: 'syllabus', keyPath: 'id', indexes: [['trackId', 'trackId'], ['parentId', 'parentId']] },
  { name: 'mistakes', keyPath: 'id', indexes: [['topic', 'topic'], ['nextDue', 'nextDue']] },
  { name: 'diary', keyPath: 'id', indexes: [['date', 'date']] },
  { name: 'media', keyPath: 'id', indexes: [['kind', 'kind']] },
  { name: 'embeddings', keyPath: 'id', indexes: [] },
  { name: 'settings', keyPath: 'key', indexes: [] },
  { name: 'tracks', keyPath: 'id', indexes: [] },
  { name: 'slotLogs', keyPath: 'id', indexes: [['date', 'date'], ['slotId', 'slotId']] },
  { name: 'sessions', keyPath: 'id', indexes: [['date', 'date'], ['nodeId', 'nodeId']] },
  { name: 'formulas', keyPath: 'id', indexes: [['topic', 'topic']] },
  { name: 'insights', keyPath: 'id', indexes: [['createdAt', 'createdAt']] },
  { name: 'word', keyPath: 'id', indexes: [['kind', 'kind']] },
  { name: 'bookmarks', keyPath: 'id', indexes: [['examId', 'examId']] }
];

let _dbPromise = null;

export function openDB() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const spec of SCHEMA) {
        const store = db.objectStoreNames.contains(spec.name)
          ? req.transaction.objectStore(spec.name)
          : db.createObjectStore(spec.name, { keyPath: spec.keyPath });
        for (const [idxName, idxPath] of spec.indexes) {
          if (!store.indexNames.contains(idxName)) {
            store.createIndex(idxName, idxPath, { unique: false });
          }
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return _dbPromise;
}

function runTx(storeName, mode, worker) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        let result;
        const req = worker(store);
        if (req && typeof req.onsuccess !== 'undefined') {
          req.onsuccess = () => { result = req.result; };
          req.onerror = () => reject(req.error);
        }
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      })
  );
}

function stampRecord(storeName, record, preserveTimestamp = false) {
  const stamped = { ...record };
  if (storeName !== 'settings') {
    if (!preserveTimestamp || !stamped.updatedAt) stamped.updatedAt = Date.now();
    if (typeof stamped.deleted === 'undefined') stamped.deleted = false;
  }
  return stamped;
}

export const db = {
  open: openDB,

  get(storeName, key) {
    return runTx(storeName, 'readonly', (s) => s.get(key));
  },

  async getAll(storeName, { includeDeleted = false } = {}) {
    const rows = await runTx(storeName, 'readonly', (s) => s.getAll());
    return includeDeleted ? rows : rows.filter((r) => !r.deleted);
  },

  async getByIndex(storeName, indexName, value, { includeDeleted = false } = {}) {
    const rows = await runTx(storeName, 'readonly', (s) => s.index(indexName).getAll(value));
    return includeDeleted ? rows : rows.filter((r) => !r.deleted);
  },

  put(storeName, record, { preserveTimestamp = false } = {}) {
    const payload = stampRecord(storeName, record, preserveTimestamp);
    return runTx(storeName, 'readwrite', (s) => s.put(payload)).then(() => payload);
  },

  putMany(storeName, records = []) {
    if (!records.length) return Promise.resolve([]);
    const now = Date.now();
    const stamped = records.map((r) => stampRecord(storeName, { ...r, updatedAt: r.updatedAt || now }, true));
    return openDB().then(
      (database) =>
        new Promise((resolve, reject) => {
          const tx = database.transaction(storeName, 'readwrite');
          const store = tx.objectStore(storeName);
          for (const item of stamped) store.put(item);
          tx.oncomplete = () => resolve(stamped);
          tx.onerror = () => reject(tx.error);
        })
    );
  },

  async softDelete(storeName, key) {
    const existing = await this.get(storeName, key);
    if (!existing) return null;
    const tombstone = { ...existing, deleted: true, updatedAt: Date.now() };
    return runTx(storeName, 'readwrite', (s) => s.put(tombstone)).then(() => tombstone);
  },

  hardDelete(storeName, key) {
    return runTx(storeName, 'readwrite', (s) => s.delete(key));
  },

  clear(storeName) {
    return runTx(storeName, 'readwrite', (s) => s.clear());
  },

  async getSetting(key, fallback = null) {
    const row = await this.get('settings', key);
    return row ? row.value : fallback;
  },

  setSetting(key, value, updatedAt = Date.now()) {
    return runTx('settings', 'readwrite', (s) => s.put({ key, value, updatedAt }));
  },

  listStores() {
    return SCHEMA.map((s) => s.name);
  }
};
