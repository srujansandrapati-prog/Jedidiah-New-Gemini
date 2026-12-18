import { db } from '../core/db.js';
import { bus } from '../core/bus.js';
import { router } from '../core/router.js';
import { todayISO, weekdayShort, escapeHTML, formatDuration } from '../core/util.js';
import { openModal, toast, emptyStateHTML } from '../core/ui.js';
import { listProfiles, getActiveProfileId, setActiveProfile } from '../profiles.js';
import {
  getTodaySlots,
  getLogsForDate,
  setSlotStatus,
  computeSlotStatus,
  slotDurationMinutes,
  getDailyCheckIn,
  saveDailyCheckIn,
  getStreakAndProgress
} from '../schedule.js';
import { startTimer, getActiveTimer, openFocusMode, getWeeklyStudyStats } from '../timers.js';

const STATUS_BADGE = {
  active: { text: 'Active Now', cls: 'badge-blue' },
  upcoming: { text: 'Upcoming', cls: 'badge-warn' },
  done: { text: 'Done', cls: 'badge-green' },
  skipped: { text: 'Skipped', cls: 'badge-red' },
  missed: { text: 'Pending', cls: 'badge-red' }
};

function launchSlotLink(slot) {
  if (!slot.link) return;
  if (slot.link.type === 'exam') {
    router.navigate('mocktests', { examId: slot.link.examId || '', slotId: slot.id });
  } else if (slot.link.type === 'syllabus') {
    router.navigate('progress', {
      tab: 'syllabus',
      trackId: slot.link.trackId || '',
      nodeId: slot.link.nodeId || '',
      slotId: slot.id
    });
  }
}

async function openQuickTimerModal() {
  const [tracks, syllabusNodes] = await Promise.all([
    db.getAll('tracks'),
    db.getAll('syllabus')
  ]);

  const nodeOptions = syllabusNodes
    .map((n) => {
      const tr = tracks.find((t) => t.id === n.trackId);
      const prefix = tr ? `${tr.name}: ` : '';
      return `<option value="${escapeHTML(n.id)}" data-track="${escapeHTML(n.trackId || '')}">${escapeHTML(prefix + n.title)}</option>`;
    })
    .join('');

  openModal({
    title: 'Start Study Room Timer',
    bodyHTML: `
      <div class="field">
        <label class="field-label" for="qt-title">Room / Topic Name</label>
        <input id="qt-title" class="input" type="text" placeholder="e.g., Power Systems — Fault Analysis" value="Deep Study Session" />
      </div>
      <div class="grid-2">
        <div class="field">
          <label class="field-label" for="qt-mode">Timer Mode</label>
          <select id="qt-mode" class="select">
            <option value="countdown">Countdown (Focus)</option>
            <option value="stopwatch">Stopwatch (Open Room)</option>
          </select>
        </div>
        <div class="field">
          <label class="field-label" for="qt-mins">Duration (Minutes)</label>
          <input id="qt-mins" class="input" type="number" min="5" max="360" value="45" />
        </div>
      </div>
      <div class="field">
        <label class="field-label" for="qt-node">Link to Syllabus Node (optional)</label>
        <select id="qt-node" class="select">
          <option value="">— No syllabus link —</option>
          ${nodeOptions}
        </select>
      </div>
      <label class="check-inline">
        <input id="qt-focus" type="checkbox" checked />
        <span>Launch Distraction-Free Focus Mode</span>
      </label>
    `,
    actions: [
      { label: 'Cancel', className: 'btn-ghost', onClick: (close) => close() },
      {
        label: 'Start Timer',
        className: 'btn-primary',
        onClick: async (close, card) => {
          const title = card.querySelector('#qt-title').value.trim() || 'Study Session';
          const mode = card.querySelector('#qt-mode').value;
          const targetMinutes = Number(card.querySelector('#qt-mins').value) || 45;
          const nodeSel = card.querySelector('#qt-node');
          const nodeId = nodeSel.value || null;
          const trackId = nodeSel.selectedOptions[0]?.dataset.track || null;
          const openFocus = card.querySelector('#qt-focus').checked;
          close();
          await startTimer({ title, mode, targetMinutes, trackId, nodeId, openFocus });
        }
      }
    ]
  });
}

export async function mount({ viewEl, actionsEl }) {
  actionsEl.innerHTML = `
    <button type="button" class="btn btn-secondary btn-sm" id="btn-quick-timer">+ Study Room</button>
    <button type="button" class="btn btn-primary btn-sm" id="btn-goto-schedule">Edit Schedule</button>
  `;

  actionsEl.querySelector('#btn-quick-timer').onclick = () => openQuickTimerModal();
  actionsEl.querySelector('#btn-goto-schedule').onclick = () => router.navigate('schedule');

  async function render() {
    const today = new Date();
    const dateISO = todayISO(today);
    const dayName = weekdayShort(today);

    const [profiles, activeProfileId, slots, logsMap, checkIn, stats, weekly] = await Promise.all([
      listProfiles(),
      getActiveProfileId(),
      getTodaySlots(null, today),
      getLogsForDate(dateISO),
      getDailyCheckIn(dateISO),
      getStreakAndProgress(dateISO),
      getWeeklyStudyStats()
    ]);

    const enriched = slots.map((slot) => {
      const log = logsMap.get(slot.id) || null;
      const status = computeSlotStatus(slot, log, today);
      return { slot, log, status };
    });

    const doneCount = enriched.filter((x) => x.status === 'done').length;
    const spotlight =
      enriched.find((x) => x.status === 'active') ||
      enriched.find((x) => x.status === 'upcoming') ||
      enriched.find((x) => x.status === 'missed') ||
      null;

    const activeTimer = getActiveTimer();
    const maxWeekMin = Math.max(30, ...weekly.days.map((d) => d.minutes));

    viewEl.innerHTML = `
      <section class="today-header card">
        <div class="today-header-row">
          <div>
            <div class="eyebrow">${dayName} · ${dateISO}</div>
            <h2 class="today-greeting">Daily Focus Command</h2>
          </div>
          <div class="profile-switcher-wrap">
            <label class="field-label" for="today-profile-select">Active Profile</label>
            <select id="today-profile-select" class="select select-compact">
              ${profiles
                .map(
                  (p) =>
                    `<option value="${escapeHTML(p.id)}" ${p.id === activeProfileId ? 'selected' : ''}>${escapeHTML(p.name)} (${escapeHTML(p.kind)})</option>`
                )
                .join('')}
            </select>
          </div>
        </div>

        <div class="kpi-strip">
          <div class="kpi-box">
            <span class="kpi-label">Study Today</span>
            <strong class="kpi-val">${stats.todayMinutes} / ${stats.dailyGoalMin} min</strong>
            <div class="progress-bar"><div class="progress-fill" style="width:${stats.goalPct}%"></div></div>
          </div>
          <div class="kpi-box">
            <span class="kpi-label">Slots Completed</span>
            <strong class="kpi-val">${doneCount} / ${enriched.length}</strong>
            <span class="kpi-sub">${enriched.length ? Math.round((doneCount / enriched.length) * 100) : 0}% of today's plan</span>
          </div>
          <div class="kpi-box">
            <span class="kpi-label">Consistency Streak</span>
            <strong class="kpi-val">${stats.streak} ${stats.streak === 1 ? 'day' : 'days'}</strong>
            <span class="kpi-sub">7-day total: ${weekly.totalWeekMin} min</span>
          </div>
        </div>
      </section>

      <div class="grid-2" style="margin-top:16px">
        <section class="card">
          <div class="card-header">
            <h3 class="card-title">${spotlight?.status === 'active' ? 'Active Slot Now' : 'Up Next'}</h3>
            ${spotlight ? `<span class="badge ${STATUS_BADGE[spotlight.status].cls}">${STATUS_BADGE[spotlight.status].text}</span>` : ''}
          </div>
          ${
            spotlight
              ? `
            <div class="spotlight-time">${escapeHTML(spotlight.slot.start)} – ${escapeHTML(spotlight.slot.end)} · ${slotDurationMinutes(spotlight.slot)} min</div>
            <h3 class="spotlight-title">${escapeHTML(spotlight.slot.title)}</h3>
            <div class="chip-row">
              <span class="badge badge-blue">${escapeHTML(spotlight.slot.category)}</span>
              ${spotlight.slot.alarm?.enabled ? `<span class="badge ${spotlight.slot.alarm.strict ? 'badge-red' : 'badge-warn'}">${spotlight.slot.alarm.strict ? 'Strict Alarm' : 'Alarm On'}</span>` : ''}
              ${spotlight.slot.link ? `<span class="badge badge-green">Linked: ${escapeHTML(spotlight.slot.link.label || spotlight.slot.link.type)}</span>` : ''}
            </div>
            ${spotlight.slot.notes ? `<p class="muted-note">${escapeHTML(spotlight.slot.notes)}</p>` : ''}
            <div class="action-row">
              <button type="button" class="btn btn-primary btn-sm" data-spot-start="${escapeHTML(spotlight.slot.id)}">
                ${activeTimer?.slotId === spotlight.slot.id ? 'Open Focus Mode' : 'Start Focus Timer'}
              </button>
              ${
                spotlight.slot.link
                  ? `<button type="button" class="btn btn-secondary btn-sm" data-spot-link="${escapeHTML(spotlight.slot.id)}">
                      ${spotlight.slot.link.type === 'exam' ? 'Launch Mock Test →' : 'Open Syllabus →'}
                    </button>`
                  : ''
              }
              <button type="button" class="btn btn-ghost btn-sm" data-spot-done="${escapeHTML(spotlight.slot.id)}">Mark Done</button>
            </div>
          `
              : `<p class="muted-note">No remaining slots for today. Add slots in Schedule or start a free Study Room timer.</p>`
          }
        </section>

        <section class="card">
          <div class="card-header">
            <h3 class="card-title">Daily Check-In</h3>
            <span class="badge ${checkIn ? 'badge-green' : 'badge-warn'}">${checkIn ? 'Checked In' : 'Pending'}</span>
          </div>
          <form id="checkin-form">
            <div class="field">
              <label class="field-label">Energy &amp; Readiness</label>
              <div class="energy-row">
                ${['sharp', 'steady', 'low']
                  .map(
                    (lvl) => `
                  <label class="energy-pill ${(checkIn?.energy || 'steady') === lvl ? 'selected' : ''}">
                    <input type="radio" name="energy" value="${lvl}" ${(checkIn?.energy || 'steady') === lvl ? 'checked' : ''} hidden />
                    ${lvl === 'sharp' ? 'Sharp' : lvl === 'steady' ? 'Steady' : 'Low Battery'}
                  </label>
                `
                  )
                  .join('')}
              </div>
            </div>
            <div class="field">
              <label class="field-label" for="checkin-note">Top 1 Goal Today</label>
              <input id="checkin-note" class="input" type="text" placeholder="e.g., Finish Control Systems root locus PYQs" value="${escapeHTML(checkIn?.focusNote || '')}" />
            </div>
            <button type="submit" class="btn btn-secondary btn-sm">Save Check-In</button>
          </form>
        </section>
      </div>

      <section class="card" style="margin-top:16px">
        <div class="card-header">
          <h3 class="card-title">Today's Timetable (${dayName})</h3>
          <span class="muted-small">${enriched.length} scheduled slots</span>
        </div>

        ${
          enriched.length
            ? `<div class="slot-list">
                ${enriched
                  .map(({ slot, log, status }) => {
                    const badge = STATUS_BADGE[status];
                    const loggedMin = log?.studySeconds ? Math.round(log.studySeconds / 60) : 0;
                    return `
                      <div class="slot-row status-${status}">
                        <div class="slot-time-col">
                          <strong>${escapeHTML(slot.start)}</strong>
                          <span>${escapeHTML(slot.end)}</span>
                        </div>
                        <div class="slot-main-col">
                          <div class="slot-title-line">
                            <span class="slot-title">${escapeHTML(slot.title)}</span>
                            <span class="badge ${badge.cls}">${badge.text}</span>
                            <span class="badge badge-blue">${escapeHTML(slot.category)}</span>
                            ${slot.alarm?.enabled ? `<span class="badge ${slot.alarm.strict ? 'badge-red' : 'badge-warn'}">${slot.alarm.strict ? 'Strict' : 'Alarm'}</span>` : ''}
                          </div>
                          <div class="slot-meta-line">
                            <span>${slotDurationMinutes(slot)} min planned</span>
                            ${loggedMin ? `<span>· ${loggedMin} min logged</span>` : ''}
                            ${slot.link ? `<span>· Linked: <strong>${escapeHTML(slot.link.label || slot.link.type)}</strong></span>` : ''}
                          </div>
                        </div>
                        <div class="slot-actions-col">
                          ${
                            slot.link
                              ? `<button type="button" class="btn btn-secondary btn-sm" data-open-link="${escapeHTML(slot.id)}">${slot.link.type === 'exam' ? 'Test' : 'Syllabus'}</button>`
                              : ''
                          }
                          <button type="button" class="btn btn-ghost btn-sm" data-start-slot="${escapeHTML(slot.id)}">▶ Timer</button>
                          <button type="button" class="btn ${status === 'done' ? 'btn-ghost' : 'btn-primary'} btn-sm" data-toggle-done="${escapeHTML(slot.id)}" data-current="${status}">
                            ${status === 'done' ? 'Undo' : 'Done'}
                          </button>
                        </div>
                      </div>
                    `;
                  })
                  .join('')}
              </div>`
            : emptyStateHTML(
                'No slots for today',
                'Create your daily slots or switch profiles to populate Today.',
                '<button type="button" class="btn btn-primary btn-sm" id="empty-open-sched">Go to Schedule</button>'
              )
        }
      </section>

      <section class="card" style="margin-top:16px">
        <div class="card-header">
          <h3 class="card-title">7-Day Study Timer History</h3>
          <span class="muted-small">Total: ${weekly.totalWeekMin} min</span>
        </div>
        <div class="week-bars">
          ${weekly.days
            .map((d) => {
              const hPct = Math.max(4, Math.round((d.minutes / maxWeekMin) * 100));
              return `
                <div class="week-bar-col">
                  <span class="week-bar-val">${d.minutes}m</span>
                  <div class="week-bar-track">
                    <div class="week-bar-fill ${d.date === dateISO ? 'today' : ''}" style="height:${hPct}%"></div>
                  </div>
                  <span class="week-bar-lbl">${d.label}</span>
                </div>
              `;
            })
            .join('')}
        </div>
        ${
          weekly.recentSessions.length
            ? `<div class="recent-sessions">
                ${weekly.recentSessions
                  .slice(0, 4)
                  .map(
                    (s) => `
                  <div class="recent-session-row">
                    <span>${escapeHTML(s.title)}</span>
                    <span class="muted-small">${s.date} · ${formatDuration(s.durationSec)}</span>
                  </div>
                `
                  )
                  .join('')}
              </div>`
            : ''
        }
      </section>
    `;

    viewEl.querySelector('#today-profile-select')?.addEventListener('change', async (e) => {
      await setActiveProfile(e.target.value);
      toast('Switched active schedule profile', 'success');
    });

    viewEl.querySelector('#empty-open-sched')?.addEventListener('click', () => router.navigate('schedule'));

    viewEl.querySelectorAll('.energy-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        viewEl.querySelectorAll('.energy-pill').forEach((p) => p.classList.remove('selected'));
        pill.classList.add('selected');
        pill.querySelector('input').checked = true;
      });
    });

    viewEl.querySelector('#checkin-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const energy = viewEl.querySelector('input[name="energy"]:checked')?.value || 'steady';
      const focusNote = viewEl.querySelector('#checkin-note').value;
      await saveDailyCheckIn({ energy, focusNote }, dateISO);
      toast('Daily check-in saved', 'success');
    });

    const slotById = new Map(slots.map((s) => [s.id, s]));

    viewEl.querySelector('[data-spot-start]')?.addEventListener('click', async (e) => {
      const slot = slotById.get(e.currentTarget.dataset.spotStart);
      if (!slot) return;
      if (getActiveTimer()?.slotId === slot.id) {
        openFocusMode();
        return;
      }
      await startTimer({
        title: slot.title,
        mode: 'countdown',
        targetMinutes: slotDurationMinutes(slot),
        slotId: slot.id,
        trackId: slot.link?.trackId || null,
        nodeId: slot.link?.nodeId || null,
        openFocus: true
      });
    });

    viewEl.querySelector('[data-spot-link]')?.addEventListener('click', (e) => {
      const slot = slotById.get(e.currentTarget.dataset.spotLink);
      if (slot) launchSlotLink(slot);
    });

    viewEl.querySelector('[data-spot-done]')?.addEventListener('click', async (e) => {
      await setSlotStatus(e.currentTarget.dataset.spotDone, 'done', { dateISO });
      toast('Slot marked done', 'success');
    });

    viewEl.querySelectorAll('[data-start-slot]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const slot = slotById.get(btn.dataset.startSlot);
        if (!slot) return;
        await startTimer({
          title: slot.title,
          mode: 'countdown',
          targetMinutes: slotDurationMinutes(slot),
          slotId: slot.id,
          trackId: slot.link?.trackId || null,
          nodeId: slot.link?.nodeId || null,
          openFocus: false
        });
      });
    });

    viewEl.querySelectorAll('[data-open-link]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const slot = slotById.get(btn.dataset.openLink);
        if (slot) launchSlotLink(slot);
      });
    });

    viewEl.querySelectorAll('[data-toggle-done]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.toggleDone;
        const nextStatus = btn.dataset.current === 'done' ? 'pending' : 'done';
        await setSlotStatus(id, nextStatus, { dateISO });
      });
    });
  }

  await render();

  const unsubs = [
    bus.on('profiles:changed', render),
    bus.on('schedule:changed', render),
    bus.on('slotLogs:changed', render),
    bus.on('sessions:changed', render),
    bus.on('timer:changed', render)
  ];

  const minuteClock = setInterval(() => {
    const active = document.activeElement;
    if (active && viewEl.contains(active) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) {
      return;
    }
    render();
  }, 60000);

  return () => {
    unsubs.forEach((off) => off());
    clearInterval(minuteClock);
  };
}
