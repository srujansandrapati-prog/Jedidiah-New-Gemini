import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, todayISO, formatDuration, escapeHTML } from './core/util.js';
import { toast } from './core/ui.js';
import { platform } from './platform.js';
import { addSlotStudySeconds } from './schedule.js';

const ACTIVE_TIMER_KEY = 'activeTimerState';

let state = null;
let tickInterval = null;
let focusOverlayEl = null;

function playChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    [523.25, 659.25, 783.99].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const start = ctx.currentTime + idx * 0.16;
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.16, start + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.55);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.6);
    });
    setTimeout(() => ctx.close().catch(() => {}), 1400);
  } catch {}
}

export function getElapsedSeconds(timer = state) {
  if (!timer) return 0;
  let elapsed = timer.accumulatedSec || 0;
  if (timer.status === 'running' && timer.lastResumedAt) {
    elapsed += Math.floor((Date.now() - timer.lastResumedAt) / 1000);
  }
  return Math.max(0, elapsed);
}

export function getDisplaySeconds(timer = state) {
  if (!timer) return 0;
  const elapsed = getElapsedSeconds(timer);
  if (timer.mode === 'countdown' && timer.targetSec > 0) {
    return Math.max(0, timer.targetSec - elapsed);
  }
  return elapsed;
}

export function getActiveTimer() {
  return state;
}

async function persistState() {
  await db.setSetting(ACTIVE_TIMER_KEY, state);
}

export async function initTimers() {
  const saved = await db.getSetting(ACTIVE_TIMER_KEY, null);
  if (saved && (saved.status === 'running' || saved.status === 'paused')) {
    state = saved;
    if (state.status === 'running') startTickLoop();
  }
  renderBanner();
}

export async function startTimer({
  title = 'Focus Session',
  mode = 'countdown',
  targetMinutes = 45,
  slotId = null,
  trackId = null,
  nodeId = null,
  openFocus = false
} = {}) {
  if (state) await stopAndSaveTimer({ silent: true });

  state = {
    id: uid('tmr'),
    title: String(title || 'Focus Session').trim(),
    mode: mode === 'stopwatch' ? 'stopwatch' : 'countdown',
    targetSec: mode === 'countdown' ? Math.max(60, Math.round(targetMinutes * 60)) : 0,
    slotId,
    trackId,
    nodeId,
    status: 'running',
    startedAt: Date.now(),
    lastResumedAt: Date.now(),
    accumulatedSec: 0,
    chimePlayed: false
  };

  await persistState();
  startTickLoop();
  renderBanner();
  bus.emit('timer:changed', state);

  if (openFocus) openFocusMode();
  else toast(`Timer started: ${state.title}`, 'success');
  return state;
}

export async function togglePauseTimer() {
  if (!state) return;
  if (state.status === 'running') {
    state.accumulatedSec = getElapsedSeconds(state);
    state.lastResumedAt = null;
    state.status = 'paused';
    stopTickLoop();
  } else {
    state.lastResumedAt = Date.now();
    state.status = 'running';
    startTickLoop();
  }
  await persistState();
  renderBanner();
  updateFocusOverlay();
  bus.emit('timer:changed', state);
}

export async function stopAndSaveTimer({ silent = false } = {}) {
  if (!state) return null;
  const durationSec = getElapsedSeconds(state);
  const finished = { ...state };

  stopTickLoop();
  closeFocusMode();
  state = null;
  await persistState();
  renderBanner();

  let savedSession = null;
  if (durationSec >= 10) {
    const date = todayISO();
    savedSession = {
      id: uid('sess'),
      date,
      title: finished.title,
      mode: finished.mode,
      slotId: finished.slotId || null,
      trackId: finished.trackId || null,
      nodeId: finished.nodeId || null,
      startedAt: finished.startedAt,
      endedAt: Date.now(),
      durationSec
    };
    await db.put('sessions', savedSession);
    if (finished.slotId) await addSlotStudySeconds(finished.slotId, durationSec, date);
    if (!silent) toast(`Logged ${Math.max(1, Math.round(durationSec / 60))} min — ${finished.title}`, 'success');
  } else if (!silent) {
    toast('Timer stopped (under 10s not logged).');
  }

  bus.emit('timer:changed', null);
  bus.emit('sessions:changed', savedSession);
  return savedSession;
}

function startTickLoop() {
  stopTickLoop();
  tickInterval = setInterval(async () => {
    if (!state || state.status !== 'running') return;
    if (state.mode === 'countdown' && state.targetSec > 0) {
      if (getDisplaySeconds(state) <= 0 && !state.chimePlayed) {
        state.chimePlayed = true;
        playChime();
        platform.notify('Session Complete', `${state.title} target reached.`);
        toast(`Completed: ${state.title}`, 'success', 5000);
        await persistState();
      }
    }
    renderBanner();
    updateFocusOverlay();
    bus.emit('timer:tick', { elapsed: getElapsedSeconds(state), display: getDisplaySeconds(state) });
  }, 1000);
}

function stopTickLoop() {
  if (tickInterval) { clearInterval(tickInterval); tickInterval = null; }
}

export function renderBanner() {
  const banner = document.getElementById('live-timer-banner');
  if (!banner) return;
  if (!state) { banner.hidden = true; banner.innerHTML = ''; return; }

  banner.hidden = false;
  banner.innerHTML = `
    <span class="${state.status === 'running' ? 'timer-dot pulsing' : 'timer-dot paused'}" aria-hidden="true"></span>
    <span class="live-timer-title">${escapeHTML(state.title)}</span>
    <span class="live-timer-clock">${formatDuration(getDisplaySeconds(state))}</span>
    <button type="button" class="timer-pill-btn" data-tmr-action="focus" title="Focus Mode">⤢</button>
    <button type="button" class="timer-pill-btn" data-tmr-action="toggle" title="Pause / Resume">${state.status === 'running' ? '❚❚' : '▶'}</button>
    <button type="button" class="timer-pill-btn danger" data-tmr-action="stop" title="Finish & Log">■</button>
  `;

  banner.querySelector('[data-tmr-action="focus"]').onclick = () => openFocusMode();
  banner.querySelector('[data-tmr-action="toggle"]').onclick = () => togglePauseTimer();
  banner.querySelector('[data-tmr-action="stop"]').onclick = () => stopAndSaveTimer();
}

export function openFocusMode() {
  if (!state) return;
  if (focusOverlayEl) { updateFocusOverlay(); return; }

  platform.wakeLock.acquire();
  focusOverlayEl = document.createElement('div');
  focusOverlayEl.className = 'focus-stage';
  focusOverlayEl.innerHTML = `
    <div class="focus-stage-inner">
      <div class="focus-stage-top">
        <span class="badge badge-blue">${state.mode === 'countdown' ? 'Countdown Focus' : 'Stopwatch Room'}</span>
        <button type="button" class="btn btn-ghost btn-sm" data-focus-close>Minimize</button>
      </div>
      <h2 class="focus-title">${escapeHTML(state.title)}</h2>
      <div class="focus-ring-wrap">
        <div class="focus-clock" id="focus-clock-readout">00:00</div>
        <div class="focus-sub" id="focus-sub-readout">Screen wake lock active</div>
      </div>
      <div class="focus-progress-track">
        <div class="focus-progress-fill" id="focus-progress-fill" style="width:0%"></div>
      </div>
      <div class="focus-controls">
        <button type="button" class="btn btn-primary" id="focus-toggle-btn">Pause</button>
        <button type="button" class="btn btn-secondary" id="focus-add5-btn">+5 min</button>
        <button type="button" class="btn btn-danger" id="focus-finish-btn">Finish &amp; Log</button>
      </div>
    </div>
  `;

  focusOverlayEl.querySelector('[data-focus-close]').onclick = () => closeFocusMode();
  focusOverlayEl.querySelector('#focus-toggle-btn').onclick = () => togglePauseTimer();
  focusOverlayEl.querySelector('#focus-finish-btn').onclick = () => stopAndSaveTimer();
  focusOverlayEl.querySelector('#focus-add5-btn').onclick = async () => {
    if (!state || state.mode !== 'countdown') return;
    state.targetSec += 300;
    state.chimePlayed = false;
    await persistState();
    updateFocusOverlay();
    toast('Added 5 minutes to target.');
  };

  document.body.appendChild(focusOverlayEl);
  updateFocusOverlay();
}

function updateFocusOverlay() {
  if (!focusOverlayEl || !state) return;
  const elapsed = getElapsedSeconds(state);
  focusOverlayEl.querySelector('#focus-clock-readout').textContent = formatDuration(getDisplaySeconds(state));
  focusOverlayEl.querySelector('#focus-toggle-btn').textContent = state.status === 'running' ? 'Pause' : 'Resume';
  focusOverlayEl.querySelector('#focus-add5-btn').hidden = state.mode !== 'countdown';

  const fill = focusOverlayEl.querySelector('#focus-progress-fill');
  const sub = focusOverlayEl.querySelector('#focus-sub-readout');
  if (state.mode === 'countdown' && state.targetSec > 0) {
    const pct = Math.min(100, Math.round((elapsed / state.targetSec) * 100));
    fill.style.width = `${pct}%`;
    sub.textContent = state.chimePlayed
      ? `Target reached · Elapsed ${formatDuration(elapsed)}`
      : `${pct}% complete · Elapsed ${formatDuration(elapsed)}`;
  } else {
    fill.style.width = '100%';
    sub.textContent = state.status === 'running' ? 'Recording study session · Screen awake' : 'Paused';
  }
}

export function closeFocusMode() {
  if (focusOverlayEl) { focusOverlayEl.remove(); focusOverlayEl = null; }
  platform.wakeLock.release();
}

export async function getWeeklyStudyStats() {
  const all = await db.getAll('sessions');
  const days = [];
  const today = new Date();

  for (let offset = 6; offset >= 0; offset--) {
    const d = new Date(today);
    d.setDate(today.getDate() - offset);
    const iso = todayISO(d);
    const label = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
    const totalSec = all.filter((s) => s.date === iso).reduce((acc, s) => acc + (s.durationSec || 0), 0);
    days.push({ date: iso, label, minutes: Math.round(totalSec / 60) });
  }

  return {
    days,
    totalWeekMin: days.reduce((acc, d) => acc + d.minutes, 0),
    recentSessions: all.sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0)).slice(0, 8)
  };
}
