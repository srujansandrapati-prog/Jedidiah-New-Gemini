import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, todayISO, weekdayShort, timeToMinutes } from './core/util.js';
import { WEEKDAYS, getActiveProfileId } from './profiles.js';

export const SLOT_CATEGORIES = [
  'Study',
  'Mock Test',
  'Revision',
  'Workout',
  'Break',
  'Prayer',
  'Personal'
];

export const CHALLENGE_TYPES = [
  { id: 'math', label: 'Math Problem' },
  { id: 'mistakes', label: 'Mistake Log' },
  { id: 'formulas', label: 'Formula Card' },
  { id: 'verse', label: 'Type Verse' },
  { id: 'shake', label: 'Shake Phone' }
];

export function sortSlots(slots = []) {
  return [...slots].sort((a, b) => {
    const diff = timeToMinutes(a.start) - timeToMinutes(b.start);
    if (diff !== 0) return diff;
    return timeToMinutes(a.end) - timeToMinutes(b.end);
  });
}

export function slotDurationMinutes(slot) {
  const diff = timeToMinutes(slot.end) - timeToMinutes(slot.start);
  return Math.max(1, diff);
}

export async function getSlotsByProfile(profileId) {
  const rows = await db.getByIndex('slots', 'profileId', profileId);
  return sortSlots(rows);
}

export async function getTodaySlots(profileId = null, date = new Date()) {
  const pid = profileId || (await getActiveProfileId());
  const day = weekdayShort(date);
  const all = await getSlotsByProfile(pid);
  return all.filter((s) => !Array.isArray(s.days) || s.days.length === 0 || s.days.includes(day));
}

export function findOverlaps(candidate, existingSlots = []) {
  const cStart = timeToMinutes(candidate.start);
  const cEnd = timeToMinutes(candidate.end);
  const cDays = new Set(candidate.days?.length ? candidate.days : WEEKDAYS);

  return existingSlots.filter((other) => {
    if (candidate.id && other.id === candidate.id) return false;
    const oDays = other.days?.length ? other.days : WEEKDAYS;
    const sharesDay = oDays.some((d) => cDays.has(d));
    if (!sharesDay) return false;

    const oStart = timeToMinutes(other.start);
    const oEnd = timeToMinutes(other.end);
    return cStart < oEnd && cEnd > oStart;
  });
}

export function normalizeSlotPayload(input, profileId) {
  const start = /^\d{2}:\d{2}$/.test(input.start) ? input.start : '06:00';
  const end = /^\d{2}:\d{2}$/.test(input.end) ? input.end : '07:00';
  if (timeToMinutes(end) <= timeToMinutes(start)) {
    throw new Error('End time must be after start time.');
  }

  const days = Array.isArray(input.days) && input.days.length
    ? input.days.filter((d) => WEEKDAYS.includes(d))
    : [...WEEKDAYS];

  const linkType = input.link?.type || 'none';
  const link = linkType === 'none'
    ? null
    : {
        type: linkType,
        examId: linkType === 'exam' ? (input.link.examId || '') : '',
        trackId: linkType === 'syllabus' ? (input.link.trackId || '') : '',
        nodeId: linkType === 'syllabus' ? (input.link.nodeId || '') : '',
        label: String(input.link.label || '').trim()
      };

  const alarmEnabled = Boolean(input.alarm?.enabled);
  const strict = Boolean(input.alarm?.strict);
  const challengeMix = Array.isArray(input.alarm?.challengeMix) && input.alarm.challengeMix.length
    ? input.alarm.challengeMix
    : ['math'];

  return {
    id: input.id || uid('slot'),
    profileId: input.profileId || profileId,
    title: String(input.title || '').trim() || 'Study Session',
    start,
    end,
    category: SLOT_CATEGORIES.includes(input.category) ? input.category : 'Study',
    days,
    notes: String(input.notes || '').trim(),
    attachments: Array.isArray(input.attachments) ? input.attachments : [],
    link,
    alarm: {
      enabled: alarmEnabled,
      strict,
      snoozeAllowed: strict ? false : Boolean(input.alarm?.snoozeAllowed),
      challengeMix,
      difficulty: ['easy', 'medium', 'hard'].includes(input.alarm?.difficulty) ? input.alarm.difficulty : 'medium',
      ringtoneId: input.alarm?.ringtoneId || 'default'
    }
  };
}

export async function saveSlot(input, profileId = null) {
  const pid = profileId || input.profileId || (await getActiveProfileId());
  const normalized = normalizeSlotPayload(input, pid);
  await db.put('slots', normalized);
  bus.emit('schedule:changed', { profileId: pid, slotId: normalized.id });
  bus.emit('alarms:resync-needed', { reason: 'slot-saved', slotId: normalized.id });
  return normalized;
}

export async function deleteSlot(slotId) {
  const slot = await db.get('slots', slotId);
  if (!slot) return;
  await db.softDelete('slots', slotId);
  bus.emit('schedule:changed', { profileId: slot.profileId, deletedSlotId: slotId });
  bus.emit('alarms:resync-needed', { reason: 'slot-deleted', slotId });
}

export function slotLogId(dateISO, slotId) {
  return `${dateISO}::${slotId}`;
}

export async function getLogsForDate(dateISO = todayISO()) {
  const rows = await db.getByIndex('slotLogs', 'date', dateISO);
  const map = new Map();
  for (const r of rows) {
    if (r.kind === 'checkin') continue;
    map.set(r.slotId, r);
  }
  return map;
}

export async function setSlotStatus(slotId, status, { dateISO = todayISO(), attemptId = null } = {}) {
  const id = slotLogId(dateISO, slotId);
  const existing = (await db.get('slotLogs', id)) || {
    id,
    date: dateISO,
    slotId,
    status: 'pending',
    studySeconds: 0,
    attemptId: null
  };

  const next = {
    ...existing,
    status,
    completedAt: status === 'done' ? Date.now() : existing.completedAt || null,
    attemptId: attemptId || existing.attemptId || null
  };

  await db.put('slotLogs', next);
  bus.emit('slotLogs:changed', { date: dateISO, slotId, status });
  return next;
}

export async function addSlotStudySeconds(slotId, seconds, dateISO = todayISO()) {
  if (!slotId || !seconds || seconds <= 0) return null;
  const id = slotLogId(dateISO, slotId);
  const existing = (await db.get('slotLogs', id)) || {
    id,
    date: dateISO,
    slotId,
    status: 'pending',
    studySeconds: 0,
    attemptId: null
  };

  const next = {
    ...existing,
    studySeconds: (existing.studySeconds || 0) + Math.round(seconds)
  };
  await db.put('slotLogs', next);
  bus.emit('slotLogs:changed', { date: dateISO, slotId });
  return next;
}

export function computeSlotStatus(slot, log, nowDate = new Date()) {
  if (log?.status === 'done') return 'done';
  if (log?.status === 'skipped') return 'skipped';

  const nowMin = nowDate.getHours() * 60 + nowDate.getMinutes();
  const startMin = timeToMinutes(slot.start);
  const endMin = timeToMinutes(slot.end);

  if (nowMin >= startMin && nowMin < endMin) return 'active';
  if (nowMin < startMin) return 'upcoming';
  return 'missed';
}

export async function getDailyCheckIn(dateISO = todayISO()) {
  return db.get('slotLogs', `${dateISO}::__checkin`);
}

export async function saveDailyCheckIn({ energy = 'steady', focusNote = '' }, dateISO = todayISO()) {
  const rec = {
    id: `${dateISO}::__checkin`,
    kind: 'checkin',
    date: dateISO,
    slotId: '__checkin',
    energy,
    focusNote: String(focusNote || '').trim()
  };
  await db.put('slotLogs', rec);
  bus.emit('slotLogs:changed', { date: dateISO, checkin: true });
  return rec;
}

export async function getStreakAndProgress(dateISO = todayISO()) {
  const [allLogs, allSessions, dailyGoalMin] = await Promise.all([
    db.getAll('slotLogs'),
    db.getAll('sessions'),
    db.getSetting('dailyGoalMin', 180)
  ]);

  const minutesByDate = new Map();
  const doneByDate = new Set();

  for (const s of allSessions) {
    if (!s.date) continue;
    minutesByDate.set(s.date, (minutesByDate.get(s.date) || 0) + (s.durationSec || 0) / 60);
  }

  for (const log of allLogs) {
    if (log.kind === 'checkin') continue;
    if (log.status === 'done') doneByDate.add(log.date);
  }

  let streak = 0;
  const cursor = new Date(`${dateISO}T12:00:00`);
  for (let i = 0; i < 365; i++) {
    const iso = todayISO(cursor);
    const active = doneByDate.has(iso) || (minutesByDate.get(iso) || 0) >= 15;
    if (active) {
      streak++;
    } else if (i === 0) {
      // Allow today in progress without breaking yesterday's streak
    } else {
      break;
    }
    cursor.setDate(cursor.getDate() - 1);
  }

  const todayMinutes = Math.round(minutesByDate.get(dateISO) || 0);
  const goalPct = Math.min(100, Math.round((todayMinutes / Math.max(1, dailyGoalMin)) * 100));

  return { streak, todayMinutes, dailyGoalMin, goalPct };
}
