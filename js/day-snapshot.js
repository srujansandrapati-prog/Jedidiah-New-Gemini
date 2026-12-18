import { db } from './core/db.js';
import { todayISO, formatDuration } from './core/util.js';

export async function getDaySnapshot(dateISO = todayISO()) {
  const [slotLogs, sessions, allAttempts] = await Promise.all([
    db.getByIndex('slotLogs', 'date', dateISO),
    db.getByIndex('sessions', 'date', dateISO),
    db.getAll('attempts')
  ]);

  const checkIn = slotLogs.find((r) => r.kind === 'checkin') || null;
  const doneSlots = slotLogs.filter((r) => r.kind !== 'checkin' && r.status === 'done');
  const skippedSlots = slotLogs.filter((r) => r.kind !== 'checkin' && r.status === 'skipped');

  const totalStudySec = sessions.reduce((acc, s) => acc + (Number(s.durationSec) || 0), 0);
  const totalStudyMin = Math.round(totalStudySec / 60);

  const dayStart = new Date(`${dateISO}T00:00:00`).getTime();
  const dayEnd = dayStart + 86400000;
  const attempts = allAttempts.filter(
    (a) => Number(a.submittedAt) >= dayStart && Number(a.submittedAt) < dayEnd
  );

  const topTopics = [...new Set(sessions.map((s) => s.title).filter(Boolean))].slice(0, 4);

  return {
    date: dateISO,
    energy: checkIn?.energy || null,
    focusNote: checkIn?.focusNote || '',
    doneSlotsCount: doneSlots.length,
    skippedSlotsCount: skippedSlots.length,
    sessionCount: sessions.length,
    totalStudySec,
    totalStudyMin,
    totalStudyLabel: formatDuration(totalStudySec),
    attemptsCount: attempts.length,
    attemptsSummary: attempts.map((a) => ({
      id: a.id,
      title: a.examTitle || 'Mock Test',
      score: a.totalScore,
      maxScore: a.maxScore,
      percentage: a.percentage
    })),
    topTopics
  };
}

export function formatSnapshotSummaryLine(snap) {
  if (!snap) return '';
  const parts = [];
  if (snap.totalStudyMin > 0) parts.push(`${snap.totalStudyMin} min studied`);
  if (snap.doneSlotsCount > 0) parts.push(`${snap.doneSlotsCount} slots done`);
  if (snap.attemptsCount > 0) parts.push(`${snap.attemptsCount} mock${snap.attemptsCount > 1 ? 's' : ''}`);
  if (snap.energy) parts.push(`Energy: ${snap.energy}`);
  return parts.length ? parts.join(' · ') : 'No study activity logged on this date';
}
