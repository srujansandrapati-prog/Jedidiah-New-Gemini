import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, todayISO } from './core/util.js';
import { platform } from './platform.js';
import { createProfile, WEEKDAYS } from './profiles.js';
import { normalizeSlotPayload } from './schedule.js';
import { putDiagram } from './diagrams.js';
import { DEFAULT_MARKING_RULES } from './marking.js';

function dataUrlToBlob(dataUrl = '') {
  const match = String(dataUrl).match(/^data:([^;]+);base64,(.+)$/);
  if (!match) return null;
  const mime = match[1];
  const binStr = atob(match[2]);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export function detectLegacyFormat(obj) {
  if (!obj || typeof obj !== 'object') return 'unknown';

  const hasJonathanKeys =
    Array.isArray(obj.diary) ||
    Array.isArray(obj.slots) ||
    Array.isArray(obj.schedule) ||
    Array.isArray(obj.prayers) ||
    Array.isArray(obj.verses) ||
    obj.app === 'Jonathan';

  const hasZoraphKeys =
    Array.isArray(obj.tests) ||
    Array.isArray(obj.exams) ||
    Array.isArray(obj.workspaces) ||
    Array.isArray(obj.prepExams) ||
    Array.isArray(obj.attempts) ||
    obj.app === 'Zoraph';

  if (hasJonathanKeys && hasZoraphKeys) return 'combined';
  if (hasJonathanKeys) return 'jonathan';
  if (hasZoraphKeys) return 'zoraph';
  return 'unknown';
}

async function importJonathanData(data, summary) {
  const mediaIdMap = new Map();
  const rawMedia = Array.isArray(data.media) ? data.media : [];
  for (const m of rawMedia) {
    const newId = m.id || uid('med');
    const blob = m.dataUrl
      ? dataUrlToBlob(m.dataUrl)
      : m.base64
      ? dataUrlToBlob(`data:${m.mime || 'application/octet-stream'};base64,${m.base64}`)
      : null;
    const mime = m.mime || blob?.type || 'application/octet-stream';
    const kind = m.kind || (mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : 'file');

    if (blob) {
      await platform.media.put({
        id: newId,
        kind,
        source: m.source || 'legacy-jonathan',
        name: m.name || m.title || 'Legacy Media',
        mime,
        size: blob.size,
        blob,
        createdAt: m.createdAt || Date.now()
      });
      mediaIdMap.set(m.id || newId, newId);
      summary.media++;
    }
  }

  const rawSlots = Array.isArray(data.slots)
    ? data.slots
    : Array.isArray(data.schedule)
    ? data.schedule
    : [];

  if (rawSlots.length) {
    const prof = await createProfile({
      name: data.profileName || `Jonathan Backup (${todayISO()})`,
      kind: 'Custom',
      activeDays: [...WEEKDAYS],
      isActive: false
    });

    const mappedSlots = [];
    for (const s of rawSlots) {
      try {
        mappedSlots.push(
          normalizeSlotPayload(
            {
              profileId: prof.id,
              title: s.title || s.name || 'Imported Slot',
              start: s.start || s.startTime || '06:00',
              end: s.end || s.endTime || '07:00',
              category: s.category || 'Study',
              days: Array.isArray(s.days) && s.days.length ? s.days : WEEKDAYS,
              notes: s.notes || '',
              alarm: {
                enabled: Boolean(s.alarm?.enabled ?? s.hasAlarm ?? s.strictAlarm),
                strict: Boolean(s.alarm?.strict ?? s.strictAlarm ?? true),
                challengeMix: Array.isArray(s.alarm?.challengeMix) ? s.alarm.challengeMix : ['math'],
                difficulty: s.alarm?.difficulty || 'medium'
              }
            },
            prof.id
          )
        );
      } catch {}
    }
    if (mappedSlots.length) {
      await db.putMany('slots', mappedSlots);
      summary.slots += mappedSlots.length;
    }
  }

  const rawDiary = Array.isArray(data.diary) ? data.diary : [];
  if (rawDiary.length) {
    const mappedDiary = rawDiary.map((d) => ({
      id: d.id || uid('diary'),
      date: /^\d{4}-\d{2}-\d{2}$/.test(d.date || '') ? d.date : todayISO(),
      title: String(d.title || '').trim(),
      text: String(d.text || d.content || d.body || '').trim(),
      mood: d.mood || 'focused',
      tags: Array.isArray(d.tags) ? d.tags : [],
      mediaIds: (d.mediaIds || []).map((id) => mediaIdMap.get(id) || id),
      bookmarked: Boolean(d.bookmarked || d.starred),
      wordCount: String(d.text || d.content || '').trim().split(/\s+/).filter(Boolean).length,
      createdAt: d.createdAt || Date.now()
    }));
    await db.putMany('diary', mappedDiary);
    summary.diary += mappedDiary.length;
  }

  const wordBatch = [];
  const pushWord = (arr, defaultKind) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      wordBatch.push({
        id: item.id || uid('word'),
        kind: item.kind || defaultKind,
        title: String(item.title || item.ref || 'Imported Entry').trim(),
        body: String(item.body || item.text || '').trim(),
        mood: item.mood || 'peace',
        lang: item.lang === 'te' ? 'te' : 'en',
        answered: Boolean(item.answered),
        answeredNote: String(item.answeredNote || '').trim(),
        createdAt: item.createdAt || Date.now()
      });
    }
  };

  pushWord(data.word, 'verse');
  pushWord(data.verses, 'verse');
  pushWord(data.stories, 'story');
  pushWord(data.prayers, 'prayer');

  if (wordBatch.length) {
    await db.putMany('word', wordBatch);
    summary.word += wordBatch.length;
  }
}

async function importZoraphData(data, summary) {
  const rawTests = Array.isArray(data.tests)
    ? data.tests
    : Array.isArray(data.exams)
    ? data.exams
    : [];

  for (const t of rawTests) {
    const examId = t.id || uid('exam');
    const rawQs = Array.isArray(t.questions) ? t.questions : [];
    const normalizedQs = rawQs.map((q, idx) => ({
      id: q.id || uid('q'),
      examId,
      number: Number(q.number || idx + 1),
      section: String(q.section || 'General').trim(),
      topic: String(q.topic || q.section || 'General').trim(),
      type: String(q.type || 'MCQ').toUpperCase(),
      marks: Number(q.marks || 1),
      passage: String(q.passage || '').trim(),
      text: String(q.text || q.question || '').trim(),
      options: Array.isArray(q.options)
        ? q.options.map((o, i) =>
            typeof o === 'string'
              ? { key: String.fromCharCode(65 + i), text: o }
              : { key: String(o.key || String.fromCharCode(65 + i)).toUpperCase(), text: String(o.text || '') }
          )
        : [],
      answer: q.answer,
      tolerance: Number.isFinite(Number(q.tolerance)) ? Number(q.tolerance) : 0.01,
      explanation: String(q.explanation || q.solution || '').trim()
    }));

    const examRec = {
      id: examId,
      title: String(t.title || t.name || 'Legacy Zoraph Test').trim(),
      track: String(t.track || t.category || 'GATE EE').trim(),
      subject: String(t.subject || 'Full Syllabus').trim(),
      durationMinutes: Math.max(1, Number(t.durationMinutes || t.duration || 60)),
      sections: [...new Set(normalizedQs.map((q) => q.section))],
      markingScheme: Array.isArray(t.markingScheme) && t.markingScheme.length ? t.markingScheme : DEFAULT_MARKING_RULES,
      questionCount: normalizedQs.length || Number(t.questionCount || 0),
      createdAt: t.createdAt || Date.now()
    };

    await db.put('exams', examRec);
    if (normalizedQs.length) await db.putMany('questions', normalizedQs);
    summary.exams++;
    summary.questions += normalizedQs.length;

    if (t.diagrams && typeof t.diagrams === 'object') {
      for (const [key, val] of Object.entries(t.diagrams)) {
        const blob = typeof val === 'string' ? dataUrlToBlob(val) : val?.dataUrl ? dataUrlToBlob(val.dataUrl) : null;
        if (blob) {
          await putDiagram(examId, key, blob);
          summary.diagrams++;
        }
      }
    }
  }

  if (Array.isArray(data.questions) && data.questions.length) {
    await db.putMany('questions', data.questions.map((q) => ({ id: q.id || uid('q'), ...q })));
    summary.questions += data.questions.length;
  }

  if (Array.isArray(data.attempts) && data.attempts.length) {
    const mappedAttempts = data.attempts.map((a) => ({
      id: a.id || uid('att'),
      examId: a.examId || a.testId || '',
      examTitle: a.examTitle || a.testTitle || 'Mock Test',
      mode: a.mode || 'full',
      totalScore: Number(a.totalScore ?? a.score ?? 0),
      maxScore: Number(a.maxScore ?? 100),
      percentage: Number(a.percentage ?? 0),
      accuracy: Number(a.accuracy ?? 0),
      totalQuestions: Number(a.totalQuestions ?? (a.perQuestion?.length || 0)),
      correctCount: Number(a.correctCount ?? 0),
      incorrectCount: Number(a.incorrectCount ?? 0),
      unattemptedCount: Number(a.unattemptedCount ?? 0),
      totalTimeSec: Number(a.totalTimeSec ?? 0),
      sectionStats: Array.isArray(a.sectionStats) ? a.sectionStats : [],
      perQuestion: Array.isArray(a.perQuestion) ? a.perQuestion : [],
      submittedAt: a.submittedAt || a.timestamp || Date.now()
    }));
    await db.putMany('attempts', mappedAttempts);
    summary.attempts += mappedAttempts.length;
  }

  const rawTracks = Array.isArray(data.tracks)
    ? data.tracks
    : Array.isArray(data.workspaces)
    ? data.workspaces
    : Array.isArray(data.prepExams)
    ? data.prepExams
    : [];

  for (const tr of rawTracks) {
    const trackId = tr.id || uid('trk');
    await db.put('tracks', {
      id: trackId,
      name: String(tr.name || tr.title || 'Imported Track').trim(),
      examDate: String(tr.examDate || '').trim(),
      targetScore: String(tr.targetScore || '').trim(),
      description: String(tr.description || '').trim(),
      createdAt: tr.createdAt || Date.now()
    });
    summary.tracks++;

    if (Array.isArray(tr.syllabus) && tr.syllabus.length) {
      const flat = flattenLegacySyllabus(tr.syllabus, trackId, '');
      if (flat.length) {
        await db.putMany('syllabus', flat);
        summary.syllabus += flat.length;
      }
    }
  }

  if (Array.isArray(data.syllabus) && data.syllabus.length) {
    await db.putMany('syllabus', data.syllabus.map((n) => ({ id: n.id || uid('syl'), ...n })));
    summary.syllabus += data.syllabus.length;
  }

  if (Array.isArray(data.bookmarks) && data.bookmarks.length) {
    const bms = data.bookmarks.map((b) => {
      const examId = b.examId || b.testId || '';
      const questionId = b.questionId || b.qId || '';
      return { id: b.id || `${examId}::${questionId}`, examId, questionId, createdAt: b.createdAt || Date.now() };
    });
    await db.putMany('bookmarks', bms);
  }

  const rawSessions = Array.isArray(data.sessions) ? data.sessions : Array.isArray(data.studySessions) ? data.studySessions : [];
  if (rawSessions.length) {
    const sess = rawSessions.map((s) => ({
      id: s.id || uid('sess'),
      date: s.date || todayISO(new Date(s.startedAt || Date.now())),
      title: s.title || s.roomName || 'Imported Study Session',
      mode: s.mode || 'timer',
      trackId: s.trackId || null,
      nodeId: s.nodeId || null,
      startedAt: s.startedAt || Date.now(),
      endedAt: s.endedAt || Date.now(),
      durationSec: Number(s.durationSec ?? (s.minutes ? s.minutes * 60 : 0))
    }));
    await db.putMany('sessions', sess);
    summary.sessions += sess.length;
  }
}

function flattenLegacySyllabus(items, trackId, parentId) {
  const out = [];
  items.forEach((item, idx) => {
    const id = item.id || uid('syl');
    out.push({
      id,
      trackId,
      parentId,
      title: String(item.title || item.name || 'Topic').trim(),
      status: item.status || 'Not Started',
      targetDate: String(item.targetDate || '').trim(),
      notes: String(item.notes || '').trim(),
      revisionHistory: Array.isArray(item.revisionHistory) ? item.revisionHistory : [],
      order: idx,
      createdAt: item.createdAt || Date.now()
    });
    const children = item.children || item.topics || item.subtopics || [];
    if (Array.isArray(children) && children.length) {
      out.push(...flattenLegacySyllabus(children, trackId, id));
    }
  });
  return out;
}

export async function importLegacyJsonFile(file) {
  const raw = await file.text();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON file: ${err.message}`);
  }

  const format = detectLegacyFormat(parsed);
  if (format === 'unknown') {
    throw new Error('Unrecognized legacy JSON format. Expected a Jonathan or Zoraph JSON export.');
  }

  const summary = {
    format, slots: 0, diary: 0, word: 0, media: 0,
    exams: 0, questions: 0, diagrams: 0, attempts: 0, tracks: 0, syllabus: 0, sessions: 0
  };

  if (format === 'jonathan' || format === 'combined') await importJonathanData(parsed, summary);
  if (format === 'zoraph' || format === 'combined') await importZoraphData(parsed, summary);

  for (const ev of [
    'profiles:changed', 'schedule:changed', 'diary:changed', 'word:changed',
    'media:changed', 'exams:changed', 'attempts:changed', 'syllabus:changed',
    'sessions:changed', 'alarms:resync-needed'
  ]) {
    bus.emit(ev, { legacyImported: true });
  }

  return summary;
}
