import { db } from './db.js';
import { uid } from './util.js';

const CURRENT_SCHEMA_VERSION = 1;

async function readLegacyJonathanIDB() {
  if (!indexedDB.databases) return null;
  const dbs = await indexedDB.databases().catch(() => []);
  if (!dbs.some((d) => d.name === 'jonathan_local_db')) return null;

  return new Promise((resolve) => {
    const req = indexedDB.open('jonathan_local_db');
    req.onerror = () => resolve(null);
    req.onsuccess = async () => {
      const legacyDb = req.result;
      const dump = {};
      for (const name of Array.from(legacyDb.objectStoreNames)) {
        dump[name] = await new Promise((res) => {
          try {
            const tx = legacyDb.transaction(name, 'readonly');
            const getAll = tx.objectStore(name).getAll();
            getAll.onsuccess = () => res(getAll.result || []);
            getAll.onerror = () => res([]);
          } catch {
            res([]);
          }
        });
      }
      legacyDb.close();
      resolve(dump);
    };
  });
}

function readLegacyLocalStorage() {
  const keys = ['jonathan_prefs', 'jonathan_alarms', 'jonathan_schedule', 'jonathan_settings'];
  const out = {};
  for (const key of keys) {
    try {
      const raw = localStorage.getItem(key);
      if (raw) out[key] = JSON.parse(raw);
    } catch {}
  }
  return out;
}

async function seedDefaultsIfEmpty() {
  const profiles = await db.getAll('profiles');
  let defaultProfileId = profiles[0]?.id;

  if (!defaultProfileId) {
    defaultProfileId = uid('prof');
    await db.put('profiles', {
      id: defaultProfileId,
      name: 'Regular Prep Day',
      kind: 'Regular',
      activeDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
      isActive: true,
      createdAt: Date.now()
    });
  }

  const defaultSettings = {
    lang: 'en',
    wordTabEnabled: true,
    strictAlarmNoSnooze: true,
    cloudSyncEnabled: false,
    dailyGoalMin: 180,
    sidebarCollapsed: false,
    activeProfileId: defaultProfileId
  };

  for (const [key, value] of Object.entries(defaultSettings)) {
    const existing = await db.getSetting(key, undefined);
    if (existing === undefined) await db.setSetting(key, value);
  }
  return defaultProfileId;
}

export async function runMigrations() {
  await db.open();
  const doneVersion = await db.getSetting('schemaVersion', 0);
  const defaultProfileId = await seedDefaultsIfEmpty();

  if (doneVersion < 1) {
    const legacyIDB = await readLegacyJonathanIDB();
    const legacyLS = readLegacyLocalStorage();

    if (legacyIDB) {
      if (Array.isArray(legacyIDB.diary) && legacyIDB.diary.length) {
        await db.putMany('diary', legacyIDB.diary.map((entry) => ({
          id: entry.id || uid('diary'),
          date: entry.date || new Date().toISOString().slice(0, 10),
          title: entry.title || '',
          text: entry.text || entry.content || '',
          mood: entry.mood || 'focused',
          tags: Array.isArray(entry.tags) ? entry.tags : [],
          mediaIds: entry.mediaIds || [],
          bookmarked: Boolean(entry.bookmarked),
          wordCount: String(entry.text || entry.content || '').trim().split(/\s+/).filter(Boolean).length,
          createdAt: entry.createdAt || Date.now()
        })));
      }
      if (Array.isArray(legacyIDB.word) && legacyIDB.word.length) {
        await db.putMany('word', legacyIDB.word.map((w) => ({ id: w.id || uid('word'), ...w })));
      }
      if (Array.isArray(legacyIDB.media) && legacyIDB.media.length) {
        await db.putMany('media', legacyIDB.media.map((m) => ({ id: m.id || uid('med'), ...m })));
      }
    }

    if (Array.isArray(legacyLS.jonathan_schedule) && legacyLS.jonathan_schedule.length) {
      await db.putMany('slots', legacyLS.jonathan_schedule.map((s) => ({
        id: s.id || uid('slot'),
        profileId: defaultProfileId,
        title: s.title || 'Study Slot',
        start: s.start || '05:00',
        end: s.end || '06:00',
        category: s.category || 'Study',
        days: Array.isArray(s.days) ? s.days : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
        link: s.link || null,
        alarm: s.alarm || { enabled: false, strict: true, challengeMix: ['math'], difficulty: 'medium' }
      })));
    }

    if (legacyLS.jonathan_prefs?.lang) {
      await db.setSetting('lang', legacyLS.jonathan_prefs.lang);
    }
    await db.setSetting('schemaVersion', CURRENT_SCHEMA_VERSION);
  }
}
