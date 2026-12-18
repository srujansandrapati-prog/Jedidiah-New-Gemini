import { db } from './core/db.js';
import { sha256Hex } from './core/util.js';
import { searchDocumentsByKeyword, extractSnippet, tokenize } from './keyword-index.js';

export const SEARCHABLE_STORES = [
  { id: 'diary', label: 'Diary' },
  { id: 'mistakes', label: 'Mistakes' },
  { id: 'formulas', label: 'Formulas' },
  { id: 'insights', label: 'Insights' },
  { id: 'questions', label: 'Explanations' }
];

let worker = null;
let workerReady = false;
let workerMode = 'off';
let reqSeq = 0;
const pending = new Map();

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker('./js/embed-worker.js', { type: 'module' });
  worker.onmessage = (event) => {
    const { reqId, ok, error, progress, done, total, ...rest } = event.data || {};
    const entry = pending.get(reqId);
    if (!entry) return;

    if (progress) {
      entry.onProgress?.(done, total);
      return;
    }

    pending.delete(reqId);
    if (ok) entry.resolve(rest);
    else entry.reject(new Error(error || 'Embedding worker error'));
  };
  worker.onerror = (err) => {
    for (const entry of pending.values()) {
      entry.reject(new Error(err.message || 'Worker crashed'));
    }
    pending.clear();
    workerReady = false;
  };
  return worker;
}

function callWorker(type, payload = {}, onProgress = null) {
  const w = ensureWorker();
  const reqId = ++reqSeq;
  return new Promise((resolve, reject) => {
    pending.set(reqId, { resolve, reject, onProgress });
    w.postMessage({ reqId, type, payload });
  });
}

export function getSemanticStatus() {
  return { ready: workerReady, mode: workerMode };
}

export async function initSemanticModel({ allowRemote = false } = {}) {
  const res = await callWorker('init', { allowRemote, localModelPath: '../models/' });
  workerReady = true;
  workerMode = res.mode || 'offline-local';
  await db.setSetting('semanticSearchEnabled', true);
  return { ready: true, mode: workerMode, modelId: res.modelId };
}

export async function collectIndexableDocuments(storeFilter = null) {
  const allowed = storeFilter ? new Set(storeFilter) : null;
  const want = (s) => !allowed || allowed.has(s);

  const [diary, mistakes, formulas, insights, questions] = await Promise.all([
    want('diary') ? db.getAll('diary') : [],
    want('mistakes') ? db.getAll('mistakes') : [],
    want('formulas') ? db.getAll('formulas') : [],
    want('insights') ? db.getAll('insights') : [],
    want('questions') ? db.getAll('questions') : []
  ]);

  const docs = [];

  for (const d of diary) {
    docs.push({
      id: `diary::${d.id}`,
      store: 'diary',
      sourceId: d.id,
      title: d.title || `Diary — ${d.date}`,
      text: `${d.text || ''} ${(d.tags || []).join(' ')}`.trim(),
      date: d.date || '',
      route: 'diary',
      params: { date: d.date || '' },
      updatedAt: d.updatedAt || 0
    });
  }

  for (const m of mistakes) {
    docs.push({
      id: `mistakes::${m.id}`,
      store: 'mistakes',
      sourceId: m.id,
      title: `Mistake: ${m.topic || 'General'}`,
      text: `${m.prompt || ''} ${m.answer || ''} ${m.note || ''} ${(m.tags || []).join(' ')}`.trim(),
      date: m.lastWrongAt ? new Date(m.lastWrongAt).toISOString().slice(0, 10) : '',
      route: 'progress',
      params: { tab: 'mistakes' },
      updatedAt: m.updatedAt || 0
    });
  }

  for (const f of formulas) {
    docs.push({
      id: `formulas::${f.id}`,
      store: 'formulas',
      sourceId: f.id,
      title: `${f.title || 'Formula'} (${f.topic || 'General'})`,
      text: `${f.expression || ''} ${f.hint || ''} ${f.notes || ''} ${(f.tags || []).join(' ')}`.trim(),
      date: '',
      route: 'progress',
      params: { tab: 'formulas' },
      updatedAt: f.updatedAt || 0
    });
  }

  for (const ins of insights) {
    docs.push({
      id: `insights::${ins.id}`,
      store: 'insights',
      sourceId: ins.id,
      title: ins.title || 'Study Insight',
      text: `${ins.body || ''} ${(ins.tags || []).join(' ')}`.trim(),
      date: ins.date || '',
      route: 'progress',
      params: { tab: 'studylog' },
      updatedAt: ins.updatedAt || 0
    });
  }

  for (const q of questions) {
    if (!q.explanation && !q.text) continue;
    docs.push({
      id: `questions::${q.id}`,
      store: 'questions',
      sourceId: q.id,
      title: `Q${q.number || ''} · ${q.topic || q.section || 'Question'}`,
      text: `${q.text || ''} ${q.explanation || ''}`.trim(),
      date: '',
      route: 'mocktests',
      params: { examId: q.examId || '' },
      updatedAt: q.updatedAt || 0
    });
  }

  return docs;
}

export async function syncSemanticIndex({ allowRemote = false, onProgress = null } = {}) {
  if (!workerReady) await initSemanticModel({ allowRemote });

  const [docs, existingRows] = await Promise.all([
    collectIndexableDocuments(),
    db.getAll('embeddings')
  ]);

  const existingById = new Map(existingRows.map((r) => [r.id, r]));
  const liveIds = new Set(docs.map((d) => d.id));
  const toCompute = [];

  for (const doc of docs) {
    const combined = `${doc.title}\n${doc.text}`.trim();
    if (!combined) continue;
    const hash = await sha256Hex(combined);
    const cached = existingById.get(doc.id);
    if (!cached || cached.textHash !== hash || !Array.isArray(cached.vector)) {
      toCompute.push({ id: doc.id, hash, text: combined });
    }
  }

  let pruned = 0;
  for (const old of existingRows) {
    if (!liveIds.has(old.id)) {
      await db.hardDelete('embeddings', old.id);
      pruned++;
    }
  }

  if (!toCompute.length) {
    return { computed: 0, totalIndexed: docs.length, pruned };
  }

  const res = await callWorker('embedBatch', { items: toCompute }, onProgress);
  const records = (res.vectors || []).map((v) => ({
    id: v.id,
    textHash: v.hash,
    modelId: res.modelId || 'Xenova/all-MiniLM-L6-v2',
    vector: v.vector
  }));

  if (records.length) await db.putMany('embeddings', records);
  return { computed: records.length, totalIndexed: docs.length, pruned };
}

function dotProduct(vecA, vecB) {
  if (!vecA || !vecB || vecA.length !== vecB.length) return 0;
  let sum = 0;
  for (let i = 0; i < vecA.length; i++) sum += vecA[i] * vecB[i];
  return sum;
}

export async function unifiedSearch(queryRaw = '', { stores = null, useSemantic = true, limit = 30 } = {}) {
  const query = String(queryRaw || '').trim();
  if (!query) return { results: [], semanticUsed: false, totalDocs: 0 };

  const docs = await collectIndexableDocuments(stores);
  const kwHits = searchDocumentsByKeyword(docs, query, limit * 2);
  const kwMap = new Map(kwHits.map((h) => [h.id, h.keywordScore]));
  const maxKw = kwHits.length ? Math.max(...kwHits.map((h) => h.keywordScore), 1) : 1;

  let semanticUsed = false;
  const semMap = new Map();

  if (useSemantic && workerReady) {
    try {
      const [qEmbed, cachedEmbeddings] = await Promise.all([
        callWorker('embed', { text: query }),
        db.getAll('embeddings')
      ]);

      if (Array.isArray(qEmbed.vector) && cachedEmbeddings.length) {
        semanticUsed = true;
        const vecById = new Map(cachedEmbeddings.map((e) => [e.id, e.vector]));
        for (const doc of docs) {
          const vec = vecById.get(doc.id);
          if (!vec) continue;
          const sim = dotProduct(qEmbed.vector, vec);
          if (sim > 0.24) semMap.set(doc.id, sim);
        }
      }
    } catch {
      semanticUsed = false;
    }
  }

  const queryTokens = tokenize(query);
  const merged = [];

  for (const doc of docs) {
    const kw = kwMap.get(doc.id) || 0;
    const sem = semMap.get(doc.id) || 0;
    if (kw <= 0 && sem <= 0) continue;

    const normKw = kw / maxKw;
    const score = semanticUsed ? sem * 0.65 + normKw * 0.35 : normKw;
    merged.push({
      ...doc,
      score: Math.round(score * 1000) / 1000,
      keywordScore: kw,
      semanticScore: Math.round(sem * 1000) / 1000,
      snippet: extractSnippet(doc.text, queryTokens)
    });
  }

  merged.sort((a, b) => b.score - a.score || (b.updatedAt || 0) - (a.updatedAt || 0));
  return { results: merged.slice(0, limit), semanticUsed, totalDocs: docs.length };
}
