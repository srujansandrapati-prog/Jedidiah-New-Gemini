import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, todayISO } from './core/util.js';
import { platform } from './platform.js';

export const WORD_MOODS = ['peace', 'courage', 'gratitude', 'focus', 'hope'];
export const WORD_LANGS = [
  { id: 'en', label: 'English' },
  { id: 'te', label: 'తెలుగు' }
];

const STARTER_WORD_ITEMS = [
  {
    kind: 'verse',
    title: 'Proverbs 16:3 (KJV)',
    body: 'Commit thy works unto the LORD, and thy thoughts shall be established.',
    mood: 'focus',
    lang: 'en'
  },
  {
    kind: 'verse',
    title: 'Joshua 1:9 (KJV)',
    body: 'Be strong and of a good courage; be not afraid, neither be thou dismayed.',
    mood: 'courage',
    lang: 'en'
  },
  {
    kind: 'verse',
    title: 'Psalm 118:24 (KJV)',
    body: 'This is the day which the LORD hath made; we will rejoice and be glad in it.',
    mood: 'gratitude',
    lang: 'en'
  },
  {
    kind: 'verse',
    title: 'Isaiah 26:3 (KJV)',
    body: 'Thou wilt keep him in perfect peace, whose mind is stayed on thee.',
    mood: 'peace',
    lang: 'en'
  },
  {
    kind: 'story',
    title: 'Steady Steps Before Dawn',
    body: 'A disciplined morning begins quietly before noise arrives. Small faithful efforts repeated every single day quietly reshape an entire year.',
    mood: 'focus',
    lang: 'en'
  },
  {
    kind: 'story',
    title: 'కృతజ్ఞతతో కొత్త ఉదయం',
    body: 'ప్రతి ఉదయం ఒక కొత్త అవకాశం. ప్రశాంతమైన మనస్సుతో, కృతజ్ఞతతో ఈరోజు చదువు మరియు పనులను క్రమంగా పూర్తి చేద్దాం.',
    mood: 'gratitude',
    lang: 'te'
  }
];

export async function seedDefaultWordItemsIfEmpty() {
  const existing = await db.getAll('word');
  if (existing.length > 0) return existing;

  const now = Date.now();
  const seeded = STARTER_WORD_ITEMS.map((item, idx) => ({
    id: uid('word'),
    ...item,
    answered: false,
    answeredNote: '',
    createdAt: now - idx * 1000
  }));

  await db.putMany('word', seeded);
  return seeded;
}

export async function getDailyVerse(dateISO = todayISO()) {
  await seedDefaultWordItemsIfEmpty();
  const verses = (await db.getByIndex('word', 'kind', 'verse')).filter((v) => !v.deleted);
  if (!verses.length) return null;

  let hash = 0;
  for (let i = 0; i < dateISO.length; i++) {
    hash = (hash * 31 + dateISO.charCodeAt(i)) >>> 0;
  }
  return verses[hash % verses.length];
}

export async function listWordItems({ kind = 'ALL', mood = 'ALL', lang = 'ALL', search = '' } = {}) {
  await seedDefaultWordItemsIfEmpty();
  const rows = await db.getAll('word');
  const q = String(search || '').trim().toLowerCase();

  return rows
    .filter((item) => {
      if (kind !== 'ALL' && item.kind !== kind) return false;
      if (mood !== 'ALL' && item.mood !== mood) return false;
      if (lang !== 'ALL' && item.lang !== lang) return false;
      if (q) {
        const hay = `${item.title || ''} ${item.body || ''} ${item.answeredNote || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function saveWordItem({ id = null, kind = 'verse', title = '', body = '', mood = 'peace', lang = 'en' }) {
  const cleanTitle = String(title || '').trim();
  const cleanBody = String(body || '').trim();
  if (!cleanTitle && !cleanBody) throw new Error('Enter a title or text.');

  const existing = id ? await db.get('word', id) : null;
  const record = {
    id: existing?.id || uid('word'),
    kind: ['verse', 'story', 'prayer'].includes(kind) ? kind : 'verse',
    title: cleanTitle || (kind === 'prayer' ? 'Prayer Request' : 'Untitled'),
    body: cleanBody,
    mood: WORD_MOODS.includes(mood) ? mood : 'peace',
    lang: lang === 'te' ? 'te' : 'en',
    answered: Boolean(existing?.answered),
    answeredAt: existing?.answeredAt || null,
    answeredNote: existing?.answeredNote || '',
    createdAt: existing?.createdAt || Date.now()
  };

  await db.put('word', record);
  bus.emit('word:changed', { id: record.id });
  return record;
}

export async function togglePrayerAnswered(id, answeredNote = '') {
  const existing = await db.get('word', id);
  if (!existing) return null;

  const nextAnswered = !existing.answered;
  const updated = {
    ...existing,
    answered: nextAnswered,
    answeredAt: nextAnswered ? Date.now() : null,
    answeredNote: nextAnswered ? String(answeredNote || existing.answeredNote || '').trim() : existing.answeredNote || ''
  };

  await db.put('word', updated);
  bus.emit('word:changed', { id, answered: nextAnswered });
  return updated;
}

export async function deleteWordItem(id) {
  await db.softDelete('word', id);
  bus.emit('word:changed', { deletedId: id });
}

export function speakWordItem(item) {
  if (!item) return;
  const text = `${item.title || ''}. ${item.body || ''}`.trim();
  const lang = item.lang === 'te' ? 'te-IN' : 'en-IN';
  platform.tts.speak(text, { lang, rate: 0.92 });
}
