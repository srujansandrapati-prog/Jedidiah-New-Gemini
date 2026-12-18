import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, todayISO } from './core/util.js';
import { platform } from './platform.js';

export const DIARY_MOODS = [
  { id: 'grateful', label: 'Grateful', icon: '✦' },
  { id: 'focused', label: 'Focused', icon: '◎' },
  { id: 'calm', label: 'Calm', icon: '≈' },
  { id: 'tired', label: 'Tired', icon: '☾' },
  { id: 'stressed', label: 'Stressed', icon: '△' },
  { id: 'joyful', label: 'Joyful', icon: '☀' }
];

export async function listDiaryEntries({ onlyBookmarked = false, mood = 'ALL' } = {}) {
  const rows = await db.getAll('diary');
  return rows
    .filter((entry) => {
      if (onlyBookmarked && !entry.bookmarked) return false;
      if (mood && mood !== 'ALL' && entry.mood !== mood) return false;
      return true;
    })
    .sort((a, b) => {
      const dateCmp = String(b.date || '').localeCompare(String(a.date || ''));
      if (dateCmp !== 0) return dateCmp;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
}

export async function getDiaryByDate(dateISO = todayISO()) {
  const rows = await db.getByIndex('diary', 'date', dateISO);
  if (!rows.length) return null;
  return rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
}

export async function getDiaryById(id) {
  return db.get('diary', id);
}

export async function saveDiaryEntry({
  id = null,
  date = todayISO(),
  title = '',
  text = '',
  mood = 'focused',
  tags = [],
  mediaIds = [],
  bookmarked = false,
  dailyVerseRef = ''
}) {
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : todayISO();
  const existing = id ? await db.get('diary', id) : await getDiaryByDate(cleanDate);

  const cleanTags = Array.isArray(tags)
    ? tags.map((t) => String(t).trim()).filter(Boolean)
    : String(tags || '').split(',').map((t) => t.trim()).filter(Boolean);

  const cleanText = String(text || '').trim();
  const wordCount = cleanText ? cleanText.split(/\s+/).filter(Boolean).length : 0;

  const record = {
    id: existing?.id || uid('diary'),
    date: cleanDate,
    title: String(title || '').trim(),
    text: cleanText,
    mood: DIARY_MOODS.some((m) => m.id === mood) ? mood : 'focused',
    tags: cleanTags,
    mediaIds: Array.isArray(mediaIds) ? [...new Set(mediaIds)] : existing?.mediaIds || [],
    bookmarked: Boolean(bookmarked),
    dailyVerseRef: String(dailyVerseRef || existing?.dailyVerseRef || '').trim(),
    wordCount,
    createdAt: existing?.createdAt || Date.now()
  };

  await db.put('diary', record);
  bus.emit('diary:changed', { id: record.id, date: record.date });
  return record;
}

export async function toggleDiaryBookmark(id) {
  const existing = await db.get('diary', id);
  if (!existing) return null;
  const updated = { ...existing, bookmarked: !existing.bookmarked };
  await db.put('diary', updated);
  bus.emit('diary:changed', { id, bookmarked: updated.bookmarked });
  return updated;
}

export async function deleteDiaryEntry(id) {
  const existing = await db.get('diary', id);
  if (!existing) return;
  await db.softDelete('diary', id);
  bus.emit('diary:changed', { deletedId: id, date: existing.date });
}

export async function attachMediaToDiary(file) {
  if (!file) return null;
  const mime = file.type || 'application/octet-stream';
  let kind = 'file';
  if (mime.startsWith('image/')) kind = 'image';
  else if (mime.startsWith('audio/')) kind = 'audio';
  else if (mime.startsWith('video/')) kind = 'video';
  else if (mime === 'application/pdf') kind = 'pdf';

  const record = {
    id: uid('med'),
    kind,
    source: 'diary',
    name: file.name || 'attachment',
    mime,
    size: file.size || 0,
    blob: file,
    createdAt: Date.now()
  };

  await platform.media.put(record);
  bus.emit('media:changed', { id: record.id });
  return record;
}

export async function resolveDiaryAttachments(mediaIds = []) {
  const resolved = [];
  for (const id of mediaIds) {
    const rec = await db.get('media', id);
    if (!rec || rec.deleted) continue;
    const url = await platform.media.getUrl(id);
    resolved.push({
      id: rec.id,
      name: rec.name || 'Attachment',
      kind: rec.kind || 'file',
      mime: rec.mime || '',
      url
    });
  }
  return resolved;
}

export async function getMonthCalendarData(year, monthIndex) {
  const all = await listDiaryEntries();
  const prefix = `${year}-${String(monthIndex + 1).padStart(2, '0')}-`;
  const byDate = new Map();

  for (const entry of all) {
    if (String(entry.date || '').startsWith(prefix)) {
      byDate.set(entry.date, entry);
    }
  }

  const firstDay = new Date(year, monthIndex, 1);
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const startWeekday = firstDay.getDay();

  const cells = [];
  for (let i = 0; i < startWeekday; i++) cells.push({ empty: true });
  for (let day = 1; day <= daysInMonth; day++) {
    const dateISO = `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const entry = byDate.get(dateISO) || null;
    cells.push({
      empty: false,
      day,
      dateISO,
      hasEntry: Boolean(entry),
      bookmarked: Boolean(entry?.bookmarked),
      mood: entry?.mood || null,
      entryId: entry?.id || null
    });
  }

  return { year, monthIndex, cells, entryCount: byDate.size };
}
