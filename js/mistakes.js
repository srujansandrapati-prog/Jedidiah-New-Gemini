import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid } from './core/util.js';

const REVIEW_INTERVAL_DAYS = [1, 3, 7, 14, 30];

export async function listMistakes({ topic = 'ALL', onlyDue = false, search = '' } = {}) {
  const all = await db.getAll('mistakes');
  const now = Date.now();
  const q = String(search || '').trim().toLowerCase();

  return all
    .filter((m) => {
      if (topic && topic !== 'ALL' && m.topic !== topic) return false;
      if (onlyDue && (m.nextDue || 0) > now) return false;
      if (q) {
        const hay = `${m.topic || ''} ${m.prompt || ''} ${m.note || ''} ${(m.tags || []).join(' ')} ${m.examTitle || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const aDue = (a.nextDue || 0) <= now ? 1 : 0;
      const bDue = (b.nextDue || 0) <= now ? 1 : 0;
      if (aDue !== bDue) return bDue - aDue;
      const wDiff = (b.wrongCount || 1) - (a.wrongCount || 1);
      if (wDiff !== 0) return wDiff;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
}

export async function addManualMistake({ topic, prompt, answer = '', note = '', tags = [] }) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) throw new Error('Mistake description or question prompt is required.');

  const cleanTags = Array.isArray(tags)
    ? tags.map((t) => String(t).trim()).filter(Boolean)
    : String(tags || '').split(',').map((t) => t.trim()).filter(Boolean);

  const record = {
    id: uid('mist'),
    examId: '',
    examTitle: 'Manual Entry',
    questionId: '',
    topic: String(topic || 'General').trim() || 'General',
    prompt: cleanPrompt,
    answer: String(answer || '').trim(),
    note: String(note || '').trim(),
    tags: cleanTags,
    wrongCount: 1,
    reviewStep: 0,
    lastWrongAt: Date.now(),
    nextDue: Date.now(),
    createdAt: Date.now()
  };

  await db.put('mistakes', record);
  bus.emit('mistakes:changed', { id: record.id });
  bus.emit('alarms:resync-needed', { reason: 'mistake-added' });
  return record;
}

export async function updateMistake(id, patch) {
  const existing = await db.get('mistakes', id);
  if (!existing) throw new Error('Mistake entry not found');

  const tags = patch.tags !== undefined
    ? Array.isArray(patch.tags)
      ? patch.tags
      : String(patch.tags).split(',').map((t) => t.trim()).filter(Boolean)
    : existing.tags || [];

  const updated = {
    ...existing,
    topic: patch.topic !== undefined ? String(patch.topic).trim() || existing.topic : existing.topic,
    prompt: patch.prompt !== undefined ? String(patch.prompt).trim() || existing.prompt : existing.prompt,
    answer: patch.answer !== undefined ? String(patch.answer).trim() : existing.answer,
    note: patch.note !== undefined ? String(patch.note).trim() : existing.note,
    tags
  };

  await db.put('mistakes', updated);
  bus.emit('mistakes:changed', { id });
  return updated;
}

export async function markMistakeReviewed(id, remembered = true) {
  const existing = await db.get('mistakes', id);
  if (!existing) return null;

  const currentStep = Number(existing.reviewStep || 0);
  const nextStep = remembered ? Math.min(REVIEW_INTERVAL_DAYS.length - 1, currentStep + 1) : 0;
  const days = REVIEW_INTERVAL_DAYS[nextStep];

  const updated = {
    ...existing,
    reviewStep: nextStep,
    wrongCount: remembered ? existing.wrongCount || 1 : (existing.wrongCount || 1) + 1,
    lastReviewedAt: Date.now(),
    nextDue: Date.now() + days * 86400000
  };

  await db.put('mistakes', updated);
  bus.emit('mistakes:changed', { id, reviewed: true });
  return { record: updated, nextIntervalDays: days };
}

export async function deleteMistake(id) {
  await db.softDelete('mistakes', id);
  bus.emit('mistakes:changed', { deletedId: id });
}

export async function getMistakeStats() {
  const all = await db.getAll('mistakes');
  const now = Date.now();
  const dueCount = all.filter((m) => (m.nextDue || 0) <= now).length;
  const topics = [...new Set(all.map((m) => m.topic).filter(Boolean))].sort();
  return { total: all.length, dueCount, topics };
}
