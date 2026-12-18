import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { escapeHTML, timeToMinutes } from './core/util.js';
import { openModal, toast } from './core/ui.js';
import { WEEKDAYS, createProfile, getActiveProfileId } from './profiles.js';
import { SLOT_CATEGORIES, getSlotsByProfile, findOverlaps, normalizeSlotPayload } from './schedule.js';

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export async function buildTimetablePrompt() {
  const [tracks, nodes] = await Promise.all([db.getAll('tracks'), db.getAll('syllabus')]);
  const subjects = [...new Set(nodes.filter((n) => !n.parentId).map((n) => n.title).filter(Boolean))];
  const trackNames = tracks.map((t) => t.name).filter(Boolean);

  const subjectLine = subjects.length
    ? `Use ONLY these exact syllabus subjects where relevant: ${subjects.join(', ')}.`
    : 'Use clear subject names (e.g., Network Theory, Power Systems, Signals, Control Systems, General Aptitude).';

  const trackLine = trackNames.length ? `Target exam tracks: ${trackNames.join(', ')}.` : '';

  return [
    'Generate my daily competitive-exam study timetable as STRICT JSON only (no markdown fences, no commentary).',
    trackLine,
    subjectLine,
    `Allowed "category" values: ${SLOT_CATEGORIES.join(', ')}.`,
    `Allowed "days" values: ${WEEKDAYS.join(', ')}.`,
    'Ensure NO slots overlap on the same weekday and every "end" is strictly after "start" in 24-hour HH:MM format.',
    '',
    'Required JSON schema:',
    JSON.stringify(
      {
        profileName: 'Regular Prep Day',
        slots: [
          {
            start: '05:00',
            end: '05:45',
            title: 'Wake-up & Formula Recall',
            category: 'Revision',
            subject: subjects[0] || 'Core Formulas',
            days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
            strictAlarm: true
          },
          {
            start: '05:45',
            end: '06:30',
            title: 'Morning Home Workout',
            category: 'Workout',
            subject: '',
            days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
            strictAlarm: false
          }
        ]
      },
      null,
      2
    )
  ].filter(Boolean).join('\n');
}

export function extractJSONText(raw = '') {
  const trimmed = String(raw || '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return fenced ? fenced[1].trim() : trimmed;
}

export function validateTimetablePayload(rawOrObject) {
  let parsed = rawOrObject;
  if (typeof rawOrObject === 'string') {
    try {
      parsed = JSON.parse(extractJSONText(rawOrObject));
    } catch (err) {
      return { valid: false, globalErrors: [`Invalid JSON syntax: ${err.message}`], rows: [] };
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, globalErrors: ['Root JSON must be an object with "profileName" and "slots".'], rows: [] };
  }

  const profileName = String(parsed.profileName || 'Imported Timetable').trim();
  const rawSlots = Array.isArray(parsed.slots) ? parsed.slots : null;
  if (!rawSlots || !rawSlots.length) {
    return { valid: false, globalErrors: ['"slots" must be a non-empty array.'], rows: [] };
  }

  const rows = rawSlots.map((s, index) => {
    const errors = [];
    const start = String(s?.start || '').trim();
    const end = String(s?.end || '').trim();
    const title = String(s?.title || '').trim();
    const category = String(s?.category || 'Study').trim();
    const subject = String(s?.subject || '').trim();
    const days = Array.isArray(s?.days) ? s.days.map((d) => String(d).trim()) : [];
    const strictAlarm = Boolean(s?.strictAlarm);

    if (!HHMM_RE.test(start)) errors.push('Start must be HH:MM (00:00–23:59)');
    if (!HHMM_RE.test(end)) errors.push('End must be HH:MM (00:00–23:59)');
    if (HHMM_RE.test(start) && HHMM_RE.test(end) && timeToMinutes(end) <= timeToMinutes(start)) {
      errors.push('End time must be after start time');
    }
    if (!title) errors.push('Title is required');
    if (!SLOT_CATEGORIES.includes(category)) {
      errors.push(`Category "${category}" must be one of: ${SLOT_CATEGORIES.join(', ')}`);
    }

    const badDays = days.filter((d) => !WEEKDAYS.includes(d));
    if (!days.length) errors.push('At least one weekday is required');
    if (badDays.length) errors.push(`Invalid days: ${badDays.join(', ')}`);

    return { rowIndex: index, data: { start, end, title, category, subject, days, strictAlarm }, errors };
  });

  for (let i = 0; i < rows.length; i++) {
    const a = rows[i].data;
    if (!HHMM_RE.test(a.start) || !HHMM_RE.test(a.end) || timeToMinutes(a.end) <= timeToMinutes(a.start)) continue;
    const aDays = new Set(a.days);

    for (let j = i + 1; j < rows.length; j++) {
      const b = rows[j].data;
      if (!HHMM_RE.test(b.start) || !HHMM_RE.test(b.end) || timeToMinutes(b.end) <= timeToMinutes(b.start)) continue;
      const shared = b.days.filter((d) => aDays.has(d));
      if (!shared.length) continue;

      if (timeToMinutes(a.start) < timeToMinutes(b.end) && timeToMinutes(a.end) > timeToMinutes(b.start)) {
        const msg = `Overlaps with Row ${j + 1} (${b.title || b.start}) on ${shared.join('/')}`;
        const rev = `Overlaps with Row ${i + 1} (${a.title || a.start}) on ${shared.join('/')}`;
        if (!rows[i].errors.includes(msg)) rows[i].errors.push(msg);
        if (!rows[j].errors.includes(rev)) rows[j].errors.push(rev);
      }
    }
  }

  return {
    valid: !rows.some((r) => r.errors.length > 0),
    profileName,
    globalErrors: [],
    rows
  };
}

async function resolveSubjectLink(subject, syllabusNodes) {
  if (!subject) return null;
  const target = subject.toLowerCase();
  const match = syllabusNodes.find((n) => (n.title || '').toLowerCase() === target)
    || syllabusNodes.find((n) => (n.title || '').toLowerCase().includes(target));

  if (match) {
    return { type: 'syllabus', trackId: match.trackId || '', nodeId: match.id, label: match.title };
  }
  return { type: 'syllabus', trackId: '', nodeId: '', label: subject };
}

export async function applyImportedTimetable({ mode, targetProfileId, profileName, rows }) {
  const syllabusNodes = await db.getAll('syllabus');
  const pid = targetProfileId || (await getActiveProfileId());

  let destProfileId = pid;
  if (mode === 'new-profile') {
    const allDays = [...new Set(rows.flatMap((r) => r.days))];
    const created = await createProfile({
      name: profileName || 'Imported Timetable',
      kind: 'Custom',
      activeDays: allDays.length ? allDays : WEEKDAYS,
      isActive: true
    });
    destProfileId = created.id;
  }

  const existing = mode === 'new-profile' ? [] : await getSlotsByProfile(destProfileId);

  if (mode === 'replace') {
    for (const old of existing) await db.softDelete('slots', old.id);
  }

  const inserted = [];
  const skipped = [];
  const workingPool = mode === 'merge' ? [...existing] : [];

  for (const row of rows) {
    const link = await resolveSubjectLink(row.subject, syllabusNodes);
    const candidate = normalizeSlotPayload(
      {
        profileId: destProfileId,
        title: row.title,
        start: row.start,
        end: row.end,
        category: row.category,
        days: row.days,
        link: link || { type: 'none' },
        alarm: {
          enabled: Boolean(row.strictAlarm),
          strict: Boolean(row.strictAlarm),
          challengeMix: row.strictAlarm ? ['math', 'mistakes', 'formulas'] : ['math'],
          difficulty: 'medium'
        }
      },
      destProfileId
    );

    if (mode === 'merge') {
      const conflicts = findOverlaps(candidate, workingPool);
      if (conflicts.length) {
        skipped.push({ row, reason: `Overlaps "${conflicts[0].title}" (${conflicts[0].start}–${conflicts[0].end})` });
        continue;
      }
      workingPool.push(candidate);
    }

    inserted.push(candidate);
  }

  if (inserted.length) await db.putMany('slots', inserted);

  bus.emit('schedule:changed', { profileId: destProfileId, imported: inserted.length });
  bus.emit('alarms:resync-needed', { reason: 'timetable-imported' });
  return { destProfileId, insertedCount: inserted.length, skipped };
}

export async function openTimetableImporter(targetProfileId = null) {
  const promptText = await buildTimetablePrompt();
  let draftProfileName = 'Regular Prep Day';
  let draftRows = [];
  let validation = null;

  const { card } = openModal({
    title: 'AI Timetable Importer',
    bodyHTML: `
      <div class="tt-importer">
        <div class="tt-step">
          <div class="tt-step-head">
            <strong>1. Copy Syllabus-Aware AI Prompt</strong>
            <button type="button" class="btn btn-secondary btn-sm" id="tt-copy-prompt">Copy Prompt</button>
          </div>
          <textarea id="tt-prompt-box" class="textarea mono-small" rows="4" readonly>${escapeHTML(promptText)}</textarea>
        </div>

        <div class="tt-step">
          <div class="tt-step-head">
            <strong>2. Paste AI JSON Output &amp; Validate</strong>
            <button type="button" class="btn btn-primary btn-sm" id="tt-parse-btn">Validate &amp; Load Grid</button>
          </div>
          <textarea id="tt-json-input" class="textarea mono-small" rows="5" placeholder='Paste JSON here: { "profileName": "...", "slots": [...] }'></textarea>
          <div id="tt-global-errors"></div>
        </div>

        <div id="tt-grid-section" hidden>
          <div class="tt-step-head" style="margin-top:12px">
            <strong>3. Review &amp; Edit Schedule Grid</strong>
            <button type="button" class="btn btn-ghost btn-sm" id="tt-add-row">+ Add Row</button>
          </div>
          <div class="field" style="margin-top:6px">
            <label class="field-label" for="tt-profile-name">Profile Name</label>
            <input id="tt-profile-name" class="input" type="text" value="Regular Prep Day" />
          </div>
          <div class="tt-table-wrap">
            <table class="tt-table">
              <thead>
                <tr>
                  <th>Start</th><th>End</th><th>Title</th><th>Category</th>
                  <th>Subject</th><th>Days (comma)</th><th>Strict</th><th></th>
                </tr>
              </thead>
              <tbody id="tt-grid-body"></tbody>
            </table>
          </div>
          <div id="tt-row-errors" class="tt-error-list"></div>

          <div class="tt-import-actions">
            <button type="button" class="btn btn-danger btn-sm" data-import-mode="replace">Replace Active Profile</button>
            <button type="button" class="btn btn-secondary btn-sm" data-import-mode="merge">Merge Free Gaps</button>
            <button type="button" class="btn btn-primary btn-sm" data-import-mode="new-profile">Save as New Profile</button>
          </div>
        </div>
      </div>
    `,
    onMount: (modalCard, close) => {
      modalCard.style.width = 'min(920px, 100%)';

      const jsonInput = modalCard.querySelector('#tt-json-input');
      const globalErrEl = modalCard.querySelector('#tt-global-errors');
      const gridSection = modalCard.querySelector('#tt-grid-section');
      const gridBody = modalCard.querySelector('#tt-grid-body');
      const rowErrEl = modalCard.querySelector('#tt-row-errors');
      const profileNameInput = modalCard.querySelector('#tt-profile-name');

      modalCard.querySelector('#tt-copy-prompt').onclick = async () => {
        try {
          await navigator.clipboard.writeText(promptText);
          toast('Prompt copied to clipboard', 'success');
        } catch {
          modalCard.querySelector('#tt-prompt-box').select();
          toast('Select and copy the prompt text', 'info');
        }
      };

      function readRowsFromGrid() {
        return Array.from(gridBody.querySelectorAll('tr')).map((tr) => ({
          start: tr.querySelector('[data-f="start"]').value.trim(),
          end: tr.querySelector('[data-f="end"]').value.trim(),
          title: tr.querySelector('[data-f="title"]').value.trim(),
          category: tr.querySelector('[data-f="category"]').value,
          subject: tr.querySelector('[data-f="subject"]').value.trim(),
          days: tr.querySelector('[data-f="days"]').value.split(',').map((d) => d.trim()).filter(Boolean),
          strictAlarm: tr.querySelector('[data-f="strict"]').checked
        }));
      }

      function renderGrid() {
        validation = validateTimetablePayload({
          profileName: profileNameInput.value.trim() || draftProfileName,
          slots: draftRows
        });

        gridBody.innerHTML = validation.rows
          .map(({ rowIndex, data, errors }) => `
            <tr class="${errors.length ? 'tt-row-bad' : ''}" data-row="${rowIndex}">
              <td><input class="tt-cell-input" data-f="start" value="${escapeHTML(data.start)}" placeholder="06:00" /></td>
              <td><input class="tt-cell-input" data-f="end" value="${escapeHTML(data.end)}" placeholder="07:30" /></td>
              <td><input class="tt-cell-input" data-f="title" value="${escapeHTML(data.title)}" /></td>
              <td>
                <select class="tt-cell-input" data-f="category">
                  ${SLOT_CATEGORIES.map((c) => `<option value="${c}" ${data.category === c ? 'selected' : ''}>${c}</option>`).join('')}
                </select>
              </td>
              <td><input class="tt-cell-input" data-f="subject" value="${escapeHTML(data.subject)}" /></td>
              <td><input class="tt-cell-input" data-f="days" value="${escapeHTML(data.days.join(', '))}" /></td>
              <td style="text-align:center"><input type="checkbox" data-f="strict" ${data.strictAlarm ? 'checked' : ''} /></td>
              <td><button type="button" class="icon-btn" data-rm-row="${rowIndex}" title="Remove">✕</button></td>
            </tr>
          `)
          .join('');

        rowErrEl.innerHTML = validation.rows
          .filter((r) => r.errors.length)
          .map((r) => `<div><strong>Row ${r.rowIndex + 1}:</strong> ${escapeHTML(r.errors.join(' · '))}</div>`)
          .join('');

        gridBody.querySelectorAll('input, select').forEach((inp) => {
          inp.addEventListener('change', () => { draftRows = readRowsFromGrid(); renderGrid(); });
        });
        gridBody.querySelectorAll('[data-rm-row]').forEach((btn) => {
          btn.addEventListener('click', () => {
            draftRows = readRowsFromGrid();
            draftRows.splice(Number(btn.dataset.rmRow), 1);
            renderGrid();
          });
        });
      }

      modalCard.querySelector('#tt-parse-btn').onclick = () => {
        const res = validateTimetablePayload(jsonInput.value);
        globalErrEl.innerHTML = res.globalErrors.length
          ? `<div class="tt-error-list">${res.globalErrors.map((e) => `<div>${escapeHTML(e)}</div>`).join('')}</div>`
          : '';
        if (!res.rows.length) { gridSection.hidden = true; return; }
        draftProfileName = res.profileName || 'Imported Timetable';
        profileNameInput.value = draftProfileName;
        draftRows = res.rows.map((r) => r.data);
        gridSection.hidden = false;
        renderGrid();
      };

      modalCard.querySelector('#tt-add-row').onclick = () => {
        draftRows = readRowsFromGrid();
        draftRows.push({
          start: '08:00', end: '09:00', title: 'New Study Block', category: 'Study',
          subject: '', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], strictAlarm: false
        });
        renderGrid();
      };

      modalCard.querySelectorAll('[data-import-mode]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          draftRows = readRowsFromGrid();
          renderGrid();
          if (!validation?.valid) return toast('Fix highlighted row errors before importing.', 'error');

          const mode = btn.dataset.importMode;
          const result = await applyImportedTimetable({
            mode,
            targetProfileId,
            profileName: profileNameInput.value.trim() || draftProfileName,
            rows: draftRows
          });

          if (mode === 'merge' && result.skipped.length) {
            toast(`Merged ${result.insertedCount} slots. Skipped ${result.skipped.length} overlapping slots.`, 'info', 5000);
          } else {
            toast(`Imported ${result.insertedCount} slots successfully.`, 'success');
          }
          close();
        });
      });
    },
    actions: [{ label: 'Close', className: 'btn-ghost', onClick: (close) => close() }]
  });

  return card;
}
