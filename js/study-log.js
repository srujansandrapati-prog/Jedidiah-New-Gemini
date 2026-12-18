import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, todayISO } from './core/util.js';

export async function logManualStudySession({ title, minutes, date = todayISO(), trackId = null, nodeId = null }) {
  const mins = Math.max(1, Number(minutes) || 0);
  const now = Date.now();
  const record = {
    id: uid('sess'),
    date: date || todayISO(),
    title: String(title || 'Offline Study Session').trim(),
    mode: 'manual',
    slotId: null,
    trackId: trackId || null,
    nodeId: nodeId || null,
    startedAt: now - mins * 60000,
    endedAt: now,
    durationSec: mins * 60
  };
  await db.put('sessions', record);
  bus.emit('sessions:changed', record);
  return record;
}

export async function deleteStudySession(id) {
  await db.softDelete('sessions', id);
  bus.emit('sessions:changed', { deletedId: id });
}

export async function getDailyGoalMinutes() {
  return Number(await db.getSetting('dailyGoalMin', 180)) || 180;
}

export async function setDailyGoalMinutes(minutes) {
  const clean = Math.max(15, Math.min(960, Math.round(Number(minutes) || 180)));
  await db.setSetting('dailyGoalMin', clean);
  bus.emit('sessions:changed', { dailyGoalMin: clean });
  return clean;
}

export async function getStudyMinutesByNode() {
  const sessions = await db.getAll('sessions');
  const map = new Map();
  for (const s of sessions) {
    if (!s.nodeId) continue;
    map.set(s.nodeId, (map.get(s.nodeId) || 0) + (s.durationSec || 0) / 60);
  }
  return map;
}

export async function getStudySeries(daysCount = 14) {
  const sessions = await db.getAll('sessions');
  const byDate = new Map();
  for (const s of sessions) {
    if (!s.date) continue;
    byDate.set(s.date, (byDate.get(s.date) || 0) + (s.durationSec || 0) / 60);
  }

  const labels = [];
  const minutes = [];
  const today = new Date();
  for (let offset = daysCount - 1; offset >= 0; offset--) {
    const d = new Date(today);
    d.setDate(today.getDate() - offset);
    const iso = todayISO(d);
    labels.push(iso.slice(5));
    minutes.push(Math.round(byDate.get(iso) || 0));
  }

  return { labels, minutes, totalMinutes: minutes.reduce((a, b) => a + b, 0) };
}

export async function deriveWeakAreas() {
  const attempts = await db.getAll('attempts');
  const stats = new Map();

  for (const att of attempts) {
    for (const pq of att.perQuestion || []) {
      const topic = String(pq.topic || pq.section || 'General').trim();
      if (!stats.has(topic)) {
        stats.set(topic, { topic, total: 0, correct: 0, incorrect: 0, unattempted: 0, totalTimeSec: 0 });
      }
      const row = stats.get(topic);
      row.total++;
      row.totalTimeSec += Number(pq.timeSec || 0);
      if (pq.status === 'correct') row.correct++;
      else if (pq.status === 'incorrect') row.incorrect++;
      else row.unattempted++;
    }
  }

  return Array.from(stats.values())
    .map((r) => {
      const attempted = r.correct + r.incorrect;
      const accuracy = attempted > 0 ? Math.round((r.correct / attempted) * 100) : 0;
      const avgTimeSec = r.total > 0 ? Math.round(r.totalTimeSec / r.total) : 0;
      const riskScore = (100 - accuracy) * 0.7 + r.incorrect * 8;
      return { ...r, attempted, accuracy, avgTimeSec, riskScore };
    })
    .filter((r) => r.incorrect > 0 || r.accuracy < 75)
    .sort((a, b) => b.riskScore - a.riskScore);
}

export async function listInsights(kind = 'ALL') {
  const all = await db.getAll('insights');
  return all
    .filter((item) => kind === 'ALL' || (item.kind || 'insight') === kind)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function saveInsight({ title, body, tags = [], kind = 'insight', meta = null }) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) throw new Error('Title is required.');

  const cleanTags = Array.isArray(tags)
    ? tags.filter(Boolean)
    : String(tags || '').split(',').map((t) => t.trim()).filter(Boolean);

  const record = {
    id: uid('ins'),
    kind,
    title: cleanTitle,
    body: String(body || '').trim(),
    tags: cleanTags,
    meta,
    date: todayISO(),
    createdAt: Date.now()
  };

  await db.put('insights', record);
  bus.emit('insights:changed', record);
  return record;
}

export async function logExternalTest({ platformName, testName, score, maxScore, rank = '', date = todayISO(), notes = '' }) {
  const s = Number(score);
  const m = Math.max(1, Number(maxScore) || 100);
  const pct = Number.isFinite(s) ? Math.round((s / m) * 1000) / 10 : 0;

  return saveInsight({
    kind: 'external-test',
    title: `${platformName ? `${platformName}: ` : ''}${testName || 'External Test'}`,
    body: notes,
    tags: [platformName || 'External'].filter(Boolean),
    meta: {
      platformName: String(platformName || '').trim(),
      testName: String(testName || '').trim(),
      score: Number.isFinite(s) ? s : 0,
      maxScore: m,
      percentage: pct,
      rank: String(rank || '').trim(),
      testDate: date || todayISO()
    }
  });
}

export async function deleteInsight(id) {
  await db.softDelete('insights', id);
  bus.emit('insights:changed', { deletedId: id });
}
