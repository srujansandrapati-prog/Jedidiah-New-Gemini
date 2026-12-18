import { db } from '../core/db.js';
import { bus } from '../core/bus.js';
import { escapeHTML } from '../core/util.js';
import { openModal, confirmDialog, toast, emptyStateHTML } from '../core/ui.js';
import {
  PROFILE_KINDS,
  WEEKDAYS,
  listProfiles,
  getActiveProfileId,
  setActiveProfile,
  createProfile,
  updateProfile,
  duplicateProfile,
  deleteProfile
} from '../profiles.js';
import {
  SLOT_CATEGORIES,
  CHALLENGE_TYPES,
  getSlotsByProfile,
  findOverlaps,
  saveSlot,
  deleteSlot,
  slotDurationMinutes
} from '../schedule.js';
import { openTimetableImporter } from '../timetable-importer.js';
import { triggerTestAlarm } from '../alarms.js';

function openProfileModal(existing = null) {
  const activeDays = new Set(existing?.activeDays || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);

  openModal({
    title: existing ? 'Edit Schedule Profile' : 'New Schedule Profile',
    bodyHTML: `
      <div class="field">
        <label class="field-label" for="pf-name">Profile Name</label>
        <input id="pf-name" class="input" type="text" placeholder="e.g., Mock Sunday" value="${escapeHTML(existing?.name || '')}" />
      </div>
      <div class="field">
        <label class="field-label" for="pf-kind">Profile Type</label>
        <select id="pf-kind" class="select">
          ${PROFILE_KINDS.map((k) => `<option value="${k}" ${existing?.kind === k ? 'selected' : ''}>${k}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label class="field-label">Default Active Days</label>
        <div class="day-check-grid">
          ${WEEKDAYS.map(
            (d) => `
            <label class="day-chip ${activeDays.has(d) ? 'checked' : ''}">
              <input type="checkbox" name="pf-day" value="${d}" ${activeDays.has(d) ? 'checked' : ''} hidden />
              ${d}
            </label>
          `
          ).join('')}
        </div>
      </div>
    `,
    onMount: (card) => {
      card.querySelectorAll('.day-chip').forEach((chip) => {
        chip.addEventListener('click', () => {
          const cb = chip.querySelector('input');
          cb.checked = !cb.checked;
          chip.classList.toggle('checked', cb.checked);
        });
      });
    },
    actions: [
      { label: 'Cancel', className: 'btn-ghost', onClick: (close) => close() },
      {
        label: existing ? 'Save Changes' : 'Create Profile',
        className: 'btn-primary',
        onClick: async (close, card) => {
          const name = card.querySelector('#pf-name').value.trim();
          if (!name) return toast('Enter a profile name', 'error');
          const kind = card.querySelector('#pf-kind').value;
          const days = Array.from(card.querySelectorAll('input[name="pf-day"]:checked')).map((i) => i.value);
          if (existing) {
            await updateProfile(existing.id, { name, kind, activeDays: days });
            toast('Profile updated', 'success');
          } else {
            await createProfile({ name, kind, activeDays: days, isActive: true });
            toast('Profile created & activated', 'success');
          }
          close();
        }
      }
    ]
  });
}

async function openSlotModal(profileId, existing = null, existingSlots = []) {
  const [exams, tracks, syllabusNodes] = await Promise.all([
    db.getAll('exams'),
    db.getAll('tracks'),
    db.getAll('syllabus')
  ]);

  const selectedDays = new Set(existing?.days || WEEKDAYS);
  const linkType = existing?.link?.type || 'none';
  const alarm = existing?.alarm || {
    enabled: false,
    strict: true,
    snoozeAllowed: false,
    challengeMix: ['math'],
    difficulty: 'medium'
  };
  const selectedChallenges = new Set(alarm.challengeMix || ['math']);

  const examOptions = exams
    .map(
      (ex) =>
        `<option value="${escapeHTML(ex.id)}" ${existing?.link?.examId === ex.id ? 'selected' : ''}>${escapeHTML(ex.title || ex.id)}</option>`
    )
    .join('');

  const nodeOptions = syllabusNodes
    .map((n) => {
      const tr = tracks.find((t) => t.id === n.trackId);
      const label = tr ? `${tr.name} — ${n.title}` : n.title;
      return `<option value="${escapeHTML(n.id)}" data-track="${escapeHTML(n.trackId || '')}" ${existing?.link?.nodeId === n.id ? 'selected' : ''}>${escapeHTML(label)}</option>`;
    })
    .join('');

  openModal({
    title: existing ? 'Edit Time Slot' : 'Add Time Slot',
    bodyHTML: `
      <div class="field">
        <label class="field-label" for="sl-title">Slot Title</label>
        <input id="sl-title" class="input" type="text" placeholder="e.g., Network Theory PYQs" value="${escapeHTML(existing?.title || '')}" />
      </div>

      <div class="grid-3">
        <div class="field">
          <label class="field-label" for="sl-start">Start</label>
          <input id="sl-start" class="input" type="time" value="${escapeHTML(existing?.start || '06:00')}" />
        </div>
        <div class="field">
          <label class="field-label" for="sl-end">End</label>
          <input id="sl-end" class="input" type="time" value="${escapeHTML(existing?.end || '07:30')}" />
        </div>
        <div class="field">
          <label class="field-label" for="sl-cat">Category</label>
          <select id="sl-cat" class="select">
            ${SLOT_CATEGORIES.map((c) => `<option value="${c}" ${existing?.category === c ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
        </div>
      </div>

      <div class="field">
        <label class="field-label">Repeat Days</label>
        <div class="day-check-grid">
          ${WEEKDAYS.map(
            (d) => `
            <label class="day-chip ${selectedDays.has(d) ? 'checked' : ''}">
              <input type="checkbox" name="sl-day" value="${d}" ${selectedDays.has(d) ? 'checked' : ''} hidden />
              ${d}
            </label>
          `
          ).join('')}
        </div>
      </div>

      <div class="field">
        <label class="field-label" for="sl-link-type">Study Link (Schedule-to-Exam Loop)</label>
        <select id="sl-link-type" class="select">
          <option value="none" ${linkType === 'none' ? 'selected' : ''}>None</option>
          <option value="exam" ${linkType === 'exam' ? 'selected' : ''}>Link to Mock Exam</option>
          <option value="syllabus" ${linkType === 'syllabus' ? 'selected' : ''}>Link to Syllabus Node</option>
        </select>
      </div>

      <div class="field" id="sl-link-exam-wrap" ${linkType === 'exam' ? '' : 'hidden'}>
        <label class="field-label" for="sl-link-exam">Select Mock Exam</label>
        <select id="sl-link-exam" class="select">
          <option value="">— Choose imported exam —</option>
          ${examOptions}
        </select>
      </div>

      <div class="field" id="sl-link-syl-wrap" ${linkType === 'syllabus' ? '' : 'hidden'}>
        <label class="field-label" for="sl-link-node">Select Syllabus Topic</label>
        <select id="sl-link-node" class="select">
          <option value="">— Choose syllabus node —</option>
          ${nodeOptions}
        </select>
      </div>

      <div class="field" id="sl-link-label-wrap" ${linkType === 'none' ? 'hidden' : ''}>
        <label class="field-label" for="sl-link-label">Custom Link Label (optional fallback)</label>
        <input id="sl-link-label" class="input" type="text" placeholder="e.g., GATE EE Full Mock #1" value="${escapeHTML(existing?.link?.label || '')}" />
      </div>

      <div class="alarm-box">
        <label class="check-inline">
          <input id="sl-alarm-on" type="checkbox" ${alarm.enabled ? 'checked' : ''} />
          <strong>Enable Alarm for this Slot</strong>
        </label>

        <div id="sl-alarm-fields" ${alarm.enabled ? '' : 'hidden'} style="margin-top:10px">
          <label class="check-inline">
            <input id="sl-alarm-strict" type="checkbox" ${alarm.strict ? 'checked' : ''} />
            <span>Strict Mode (No snooze — must solve challenge to stop)</span>
          </label>

          <div class="field" style="margin-top:10px">
            <label class="field-label">Challenge Pool</label>
            <div class="day-check-grid">
              ${CHALLENGE_TYPES.map(
                (ch) => `
                <label class="day-chip ${selectedChallenges.has(ch.id) ? 'checked' : ''}">
                  <input type="checkbox" name="sl-challenge" value="${ch.id}" ${selectedChallenges.has(ch.id) ? 'checked' : ''} hidden />
                  ${ch.label}
                </label>
              `
              ).join('')}
            </div>
          </div>

          <div class="field">
            <label class="field-label" for="sl-alarm-diff">Challenge Difficulty</label>
            <select id="sl-alarm-diff" class="select">
              <option value="easy" ${alarm.difficulty === 'easy' ? 'selected' : ''}>Easy</option>
              <option value="medium" ${alarm.difficulty === 'medium' ? 'selected' : ''}>Medium</option>
              <option value="hard" ${alarm.difficulty === 'hard' ? 'selected' : ''}>Hard</option>
            </select>
          </div>
        </div>
      </div>

      <div class="field" style="margin-top:12px">
        <label class="field-label" for="sl-notes">Notes (optional)</label>
        <textarea id="sl-notes" class="textarea" rows="2" placeholder="Chapters, targets, or reminders">${escapeHTML(existing?.notes || '')}</textarea>
      </div>
    `,
    onMount: (card) => {
      card.querySelectorAll('.day-chip').forEach((chip) => {
        chip.addEventListener('click', () => {
          const cb = chip.querySelector('input');
          cb.checked = !cb.checked;
          chip.classList.toggle('checked', cb.checked);
        });
      });

      const linkSel = card.querySelector('#sl-link-type');
      linkSel.addEventListener('change', () => {
        const val = linkSel.value;
        card.querySelector('#sl-link-exam-wrap').hidden = val !== 'exam';
        card.querySelector('#sl-link-syl-wrap').hidden = val !== 'syllabus';
        card.querySelector('#sl-link-label-wrap').hidden = val === 'none';
      });

      const alarmOn = card.querySelector('#sl-alarm-on');
      alarmOn.addEventListener('change', () => {
        card.querySelector('#sl-alarm-fields').hidden = !alarmOn.checked;
      });
    },
    actions: [
      { label: 'Cancel', className: 'btn-ghost', onClick: (close) => close() },
      {
        label: existing ? 'Update Slot' : 'Save Slot',
        className: 'btn-primary',
        onClick: async (close, card) => {
          try {
            const title = card.querySelector('#sl-title').value.trim();
            if (!title) return toast('Enter a slot title', 'error');

            const start = card.querySelector('#sl-start').value;
            const end = card.querySelector('#sl-end').value;
            const category = card.querySelector('#sl-cat').value;
            const days = Array.from(card.querySelectorAll('input[name="sl-day"]:checked')).map((i) => i.value);
            if (!days.length) return toast('Select at least one repeat day', 'error');

            const lType = card.querySelector('#sl-link-type').value;
            let link = { type: 'none' };
            if (lType === 'exam') {
              const sel = card.querySelector('#sl-link-exam');
              const customLabel = card.querySelector('#sl-link-label').value.trim();
              link = {
                type: 'exam',
                examId: sel.value,
                label: customLabel || (sel.value ? sel.selectedOptions[0].textContent : 'Mock Exam')
              };
            } else if (lType === 'syllabus') {
              const sel = card.querySelector('#sl-link-node');
              const customLabel = card.querySelector('#sl-link-label').value.trim();
              link = {
                type: 'syllabus',
                nodeId: sel.value,
                trackId: sel.selectedOptions[0]?.dataset.track || '',
                label: customLabel || (sel.value ? sel.selectedOptions[0].textContent : 'Syllabus Topic')
              };
            }

            const alarmEnabled = card.querySelector('#sl-alarm-on').checked;
            const strict = card.querySelector('#sl-alarm-strict').checked;
            const challengeMix = Array.from(card.querySelectorAll('input[name="sl-challenge"]:checked')).map((i) => i.value);
            const difficulty = card.querySelector('#sl-alarm-diff').value;
            const notes = card.querySelector('#sl-notes').value;

            const candidate = {
              id: existing?.id,
              profileId,
              title,
              start,
              end,
              category,
              days,
              notes,
              link,
              alarm: { enabled: alarmEnabled, strict, challengeMix, difficulty }
            };

            const overlaps = findOverlaps(candidate, existingSlots);
            if (overlaps.length) {
              const names = overlaps.map((o) => `${o.title} (${o.start}–${o.end})`).join(', ');
              const proceed = await confirmDialog('Overlapping Slot Detected', `This overlaps with: ${names}. Save anyway?`);
              if (!proceed) return;
            }

            await saveSlot(candidate, profileId);
            toast(existing ? 'Slot updated' : 'Slot added', 'success');
            close();
          } catch (err) {
            toast(err.message, 'error');
          }
        }
      }
    ]
  });
}

export async function mount({ viewEl, actionsEl }) {
  let selectedProfileId = await getActiveProfileId();
  let dayFilter = 'ALL';

  actionsEl.innerHTML = `
    <button type="button" class="btn btn-ghost btn-sm" id="btn-test-alarm">Test Alarm (10s)</button>
    <button type="button" class="btn btn-secondary btn-sm" id="btn-import-tt">AI Timetable Importer</button>
    <button type="button" class="btn btn-primary btn-sm" id="btn-add-slot">+ Add Slot</button>
  `;

  actionsEl.querySelector('#btn-test-alarm').onclick = () =>
    triggerTestAlarm({ strict: true, challengeMix: ['math', 'mistakes'], difficulty: 'medium', delaySeconds: 10 });
  actionsEl.querySelector('#btn-import-tt').onclick = () => openTimetableImporter(selectedProfileId);

  async function render() {
    const profiles = await listProfiles();
    if (!profiles.some((p) => p.id === selectedProfileId)) {
      selectedProfileId = await getActiveProfileId();
    }

    const activeProfileId = await getActiveProfileId();
    const currentProfile = profiles.find((p) => p.id === selectedProfileId) || profiles[0];
    const allSlots = await getSlotsByProfile(currentProfile.id);
    const filteredSlots = dayFilter === 'ALL'
      ? allSlots
      : allSlots.filter((s) => s.days?.includes(dayFilter));

    actionsEl.querySelector('#btn-add-slot').onclick = () => openSlotModal(currentProfile.id, null, allSlots);

    viewEl.innerHTML = `
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">Schedule Profiles</h2>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-new-profile">+ New Profile</button>
        </div>

        <div class="profile-grid">
          ${profiles
            .map((p) => {
              const isSelected = p.id === currentProfile.id;
              const isActive = p.id === activeProfileId;
              return `
                <div class="profile-card ${isSelected ? 'selected' : ''}" data-select-profile="${escapeHTML(p.id)}">
                  <div class="profile-card-top">
                    <strong>${escapeHTML(p.name)}</strong>
                    ${isActive ? '<span class="badge badge-green">Active</span>' : `<span class="badge badge-blue">${escapeHTML(p.kind)}</span>`}
                  </div>
                  <div class="muted-small">${(p.activeDays || []).join(', ') || 'Manual activation'}</div>
                  <div class="profile-card-actions">
                    ${!isActive ? `<button type="button" class="btn btn-primary btn-sm" data-activate-profile="${escapeHTML(p.id)}">Set Active</button>` : ''}
                    <button type="button" class="btn btn-ghost btn-sm" data-edit-profile="${escapeHTML(p.id)}">Edit</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-dup-profile="${escapeHTML(p.id)}">Clone</button>
                    ${profiles.length > 1 ? `<button type="button" class="btn btn-ghost btn-sm" data-del-profile="${escapeHTML(p.id)}">Delete</button>` : ''}
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </section>

      <section class="card" style="margin-top:16px">
        <div class="card-header">
          <div>
            <h3 class="card-title">${escapeHTML(currentProfile.name)} — Time Slots</h3>
            <span class="muted-small">${allSlots.length} total slots in this profile</span>
          </div>
          <div class="day-filter-bar">
            ${['ALL', ...WEEKDAYS]
              .map(
                (d) =>
                  `<button type="button" class="day-filter-btn ${dayFilter === d ? 'active' : ''}" data-day-filter="${d}">${d === 'ALL' ? 'All' : d}</button>`
              )
              .join('')}
          </div>
        </div>

        ${
          filteredSlots.length
            ? `<div class="slot-list">
                ${filteredSlots
                  .map(
                    (slot) => `
                  <div class="slot-row">
                    <div class="slot-time-col">
                      <strong>${escapeHTML(slot.start)}</strong>
                      <span>${escapeHTML(slot.end)}</span>
                    </div>
                    <div class="slot-main-col">
                      <div class="slot-title-line">
                        <span class="slot-title">${escapeHTML(slot.title)}</span>
                        <span class="badge badge-blue">${escapeHTML(slot.category)}</span>
                        ${
                          slot.alarm?.enabled
                            ? `<span class="badge ${slot.alarm.strict ? 'badge-red' : 'badge-warn'}">${slot.alarm.strict ? 'Strict Alarm' : 'Alarm'} · ${(slot.alarm.challengeMix || []).join('+')}</span>`
                            : ''
                        }
                      </div>
                      <div class="slot-meta-line">
                        <span>${slotDurationMinutes(slot)} min</span>
                        <span>· ${(slot.days || []).join(', ')}</span>
                        ${slot.link ? `<span>· Linked: <strong>${escapeHTML(slot.link.label || slot.link.type)}</strong></span>` : ''}
                      </div>
                    </div>
                    <div class="slot-actions-col">
                      <button type="button" class="btn btn-ghost btn-sm" data-edit-slot="${escapeHTML(slot.id)}">Edit</button>
                      <button type="button" class="btn btn-ghost btn-sm" data-del-slot="${escapeHTML(slot.id)}">Delete</button>
                    </div>
                  </div>
                `
                  )
                  .join('')}
              </div>`
            : emptyStateHTML(
                'No slots match this filter',
                'Add your first time slot or import an entire timetable using the AI Timetable Importer.',
                '<button type="button" class="btn btn-primary btn-sm" id="empty-add-slot">+ Add First Slot</button>'
              )
        }
      </section>
    `;

    viewEl.querySelector('#btn-new-profile').onclick = () => openProfileModal(null);
    viewEl.querySelector('#empty-add-slot')?.addEventListener('click', () => openSlotModal(currentProfile.id, null, allSlots));

    viewEl.querySelectorAll('[data-select-profile]').forEach((cardEl) => {
      cardEl.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        selectedProfileId = cardEl.dataset.selectProfile;
        render();
      });
    });

    viewEl.querySelectorAll('[data-activate-profile]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await setActiveProfile(btn.dataset.activateProfile);
        selectedProfileId = btn.dataset.activateProfile;
        toast('Profile activated', 'success');
      });
    });

    viewEl.querySelectorAll('[data-edit-profile]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = profiles.find((p) => p.id === btn.dataset.editProfile);
        if (target) openProfileModal(target);
      });
    });

    viewEl.querySelectorAll('[data-dup-profile]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const copy = await duplicateProfile(btn.dataset.dupProfile);
        selectedProfileId = copy.id;
        toast(`Cloned as "${copy.name}"`, 'success');
      });
    });

    viewEl.querySelectorAll('[data-del-profile]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const ok = await confirmDialog('Delete Profile', 'Delete this profile and all its slots?');
        if (!ok) return;
        try {
          await deleteProfile(btn.dataset.delProfile);
          toast('Profile deleted', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });

    viewEl.querySelectorAll('[data-day-filter]').forEach((btn) => {
      btn.addEventListener('click', () => { dayFilter = btn.dataset.dayFilter; render(); });
    });

    const slotMap = new Map(allSlots.map((s) => [s.id, s]));
    viewEl.querySelectorAll('[data-edit-slot]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const slot = slotMap.get(btn.dataset.editSlot);
        if (slot) openSlotModal(currentProfile.id, slot, allSlots);
      });
    });

    viewEl.querySelectorAll('[data-del-slot]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const ok = await confirmDialog('Delete Slot', 'Remove this time slot from the schedule?');
        if (!ok) return;
        await deleteSlot(btn.dataset.delSlot);
        toast('Slot removed', 'success');
      });
    });
  }

  await render();

  const unsubs = [
    bus.on('profiles:changed', render),
    bus.on('schedule:changed', render)
  ];

  return () => unsubs.forEach((off) => off());
}
