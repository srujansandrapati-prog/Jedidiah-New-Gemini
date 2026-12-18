import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, weekdayShort } from './core/util.js';
import { toast } from './core/ui.js';
import { platform } from './platform.js';
import { getActiveProfileId, WEEKDAYS } from './profiles.js';
import { getSlotsByProfile } from './schedule.js';
import { buildChallengePack } from './challenges.js';
import { showAlarmOverlay, isAlarmOverlayOpen } from './alarm-overlay.js';

let cachedAlarms = [];
let webPollTimer = null;
const firedMinuteGuards = new Set();

export function computeNextTriggerMs(hhmm = '06:00', days = WEEKDAYS, nowDate = new Date()) {
  const [hour, minute] = String(hhmm).split(':').map(Number);
  const validDays = Array.isArray(days) && days.length ? days : WEEKDAYS;

  for (let offset = 0; offset <= 7; offset++) {
    const cand = new Date(nowDate);
    cand.setSeconds(0, 0);
    cand.setDate(nowDate.getDate() + offset);
    cand.setHours(hour, minute, 0, 0);
    if (validDays.includes(weekdayShort(cand)) && cand.getTime() > nowDate.getTime()) {
      return cand.getTime();
    }
  }
  return Date.now() + 86400000;
}

export async function syncAllAlarms() {
  const activeProfileId = await getActiveProfileId();
  const slots = await getSlotsByProfile(activeProfileId);
  const enabledSlots = slots.filter((s) => s.alarm?.enabled);

  const built = [];
  for (const slot of enabledSlots) {
    const [hour, minute] = slot.start.split(':').map(Number);
    const strict = Boolean(slot.alarm.strict);
    const challengeCount = strict ? (slot.alarm.difficulty === 'hard' ? 3 : 2) : 1;
    const pack = await buildChallengePack({
      challengeMix: slot.alarm.challengeMix || ['math'],
      difficulty: slot.alarm.difficulty || 'medium',
      count: challengeCount
    });

    built.push({
      id: slot.id,
      slotId: slot.id,
      title: slot.title,
      hour,
      minute,
      timeLabel: `${slot.start} – ${slot.end}`,
      days: slot.days?.length ? slot.days : [...WEEKDAYS],
      strict,
      snoozeAllowed: strict ? false : Boolean(slot.alarm.snoozeAllowed),
      difficulty: slot.alarm.difficulty || 'medium',
      challengeMix: slot.alarm.challengeMix || ['math'],
      nextTriggerAt: computeNextTriggerMs(slot.start, slot.days),
      pack
    });
  }

  cachedAlarms = built;
  await db.setSetting('scheduledAlarmsCache', built);
  await platform.alarms.sync(built);
  bus.emit('alarms:updated', built);
  return built;
}

function handleTriggeredPayload(payload) {
  if (isAlarmOverlayOpen()) return;
  let alarm = payload;
  if (typeof payload === 'string') alarm = JSON.parse(payload);
  else if (payload?.alarm) alarm = typeof payload.alarm === 'string' ? JSON.parse(payload.alarm) : payload.alarm;
  if (!alarm) return;

  platform.notify(alarm.title || 'Jedidiah Alarm', alarm.strict ? 'Solve challenge to stop alarm.' : 'Scheduled slot starting.');

  showAlarmOverlay(alarm, {
    onResolved: async () => { await syncAllAlarms(); },
    onSnooze: (snoozedAlarm, minutes) => {
      if (snoozedAlarm.strict) return;
      toast(`Snoozed "${snoozedAlarm.title}" for ${minutes} min`, 'info');
      setTimeout(() => handleTriggeredPayload(snoozedAlarm), minutes * 60 * 1000);
    }
  });
}

function startWebAlarmLoop() {
  if (platform.isNative) return;
  if (webPollTimer) clearInterval(webPollTimer);

  webPollTimer = setInterval(() => {
    if (isAlarmOverlayOpen() || !cachedAlarms.length) return;
    const now = new Date();
    const day = weekdayShort(now);
    const h = now.getHours();
    const m = now.getMinutes();
    const stamp = `${now.toISOString().slice(0, 10)}-${h}:${m}`;

    for (const alarm of cachedAlarms) {
      if (alarm.hour === h && alarm.minute === m && alarm.days.includes(day)) {
        const guardKey = `${alarm.id}::${stamp}`;
        if (firedMinuteGuards.has(guardKey)) continue;
        firedMinuteGuards.add(guardKey);
        handleTriggeredPayload(alarm);
        break;
      }
    }
  }, 5000);
}

export async function triggerTestAlarm({ strict = true, challengeMix = ['math'], difficulty = 'medium', delaySeconds = 10 } = {}) {
  const pack = await buildChallengePack({ challengeMix, difficulty, count: strict ? 2 : 1 });
  const testAlarm = {
    id: uid('testalarm'),
    title: 'Test Strict Alarm',
    timeLabel: `${delaySeconds}s Test Ring`,
    strict,
    snoozeAllowed: !strict,
    pack
  };

  if (platform.isNative && window.Capacitor?.Plugins?.JonathanAlarm?.scheduleTestRing) {
    await window.Capacitor.Plugins.JonathanAlarm.scheduleTestRing({
      delaySeconds,
      alarm: JSON.stringify(testAlarm)
    });
    toast(`Native test alarm armed for ${delaySeconds} seconds (lock screen to verify).`, 'success', 4000);
    return;
  }

  toast(`Web test alarm will ring in ${delaySeconds}s (keep tab open).`, 'info');
  setTimeout(() => handleTriggeredPayload(testAlarm), delaySeconds * 1000);
}

export function getScheduledAlarms() {
  return cachedAlarms;
}

export async function initAlarms() {
  platform.alarms.onTriggered((event) => handleTriggeredPayload(event));

  if (platform.isNative) {
    try {
      const pending = await platform.alarms.getPending();
      if (pending?.ringingAlarm) handleTriggeredPayload(pending.ringingAlarm);
    } catch (err) {
      console.warn('[Alarms] pending restore skipped:', err);
    }
  }

  await syncAllAlarms();
  startWebAlarmLoop();

  bus.on('alarms:resync-needed', () => syncAllAlarms().catch((e) => console.error('[Alarms sync]', e)));
  bus.on('profiles:changed', () => syncAllAlarms().catch((e) => console.error('[Alarms profile sync]', e)));
}
