import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, escapeHTML } from './core/util.js';
import { openModal, toast } from './core/ui.js';
import { SYLLABUS_STATUSES, listTracks, createTrack } from './syllabus.js';

export function buildSyllabusPrompt(examName = 'GATE EE / UPSC ESE / TSPSC') {
  return [
    `Convert the syllabus for "${examName}" into STRICT JSON only (no markdown explanation outside JSON).`,
    'Structure it hierarchically as sections (subjects) -> topics -> optional subtopics.',
    'Keep titles concise and exam-accurate so they double as study timer rooms and timetable links.',
    '',
    'Required JSON Schema:',
    JSON.stringify(
      {
        trackName: examName,
        examDate: '2027-02-07',
        targetScore: '75 / 100',
        sections: [
          {
            title: 'Power Systems',
            topics: [
              {
                title: 'Fault Analysis',
                targetDate: '',
                subtopics: ['Symmetrical Faults', 'Sequence Networks', 'LG / LL / LLG Faults']
              },
              {
                title: 'Power System Stability',
                subtopics: ['Swing Equation', 'Equal Area Criterion']
              }
            ]
          }
        ]
      },
      null,
      2
    )
  ].join('\n');
}

function stripFences(raw = '') {
  const s = String(raw || '').trim();
  const match = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return match ? match[1].trim() : s;
}

export function validateSyllabusJSON(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(stripFences(rawText));
  } catch (err) {
    return { valid: false, errors: [`Invalid JSON syntax: ${err.message}`] };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, errors: ['Root JSON must be an object.'] };
  }

  const sections = Array.isArray(parsed.sections)
    ? parsed.sections
    : Array.isArray(parsed.subjects)
    ? parsed.subjects
    : null;

  if (!sections || !sections.length) {
    return { valid: false, errors: ['JSON must contain a non-empty "sections" (or "subjects") array.'] };
  }

  const errors = [];
  const previewCounts = { sections: 0, topics: 0, subtopics: 0 };
  const normalizedTree = [];

  sections.forEach((sec, sIdx) => {
    const secTitle = String(typeof sec === 'string' ? sec : sec?.title || sec?.name || '').trim();
    if (!secTitle) { errors.push(`Section #${sIdx + 1} is missing a "title".`); return; }
    previewCounts.sections++;

    const rawTopics = Array.isArray(sec?.topics) ? sec.topics : Array.isArray(sec?.children) ? sec.children : [];
    const topics = [];

    rawTopics.forEach((tp, tIdx) => {
      const tpTitle = String(typeof tp === 'string' ? tp : tp?.title || tp?.name || '').trim();
      if (!tpTitle) { errors.push(`Section "${secTitle}" topic #${tIdx + 1} is missing a title.`); return; }
      previewCounts.topics++;

      const rawSubs = Array.isArray(tp?.subtopics) ? tp.subtopics : Array.isArray(tp?.children) ? tp.children : [];
      const subtopics = rawSubs
        .map((sub) => {
          const title = String(typeof sub === 'string' ? sub : sub?.title || sub?.name || '').trim();
          if (!title) return null;
          previewCounts.subtopics++;
          return {
            title,
            status: SYLLABUS_STATUSES.includes(sub?.status) ? sub.status : 'Not Started',
            targetDate: String(sub?.targetDate || '').trim(),
            notes: String(sub?.notes || '').trim()
          };
        })
        .filter(Boolean);

      topics.push({
        title: tpTitle,
        status: SYLLABUS_STATUSES.includes(tp?.status) ? tp.status : 'Not Started',
        targetDate: String(tp?.targetDate || '').trim(),
        notes: String(tp?.notes || '').trim(),
        subtopics
      });
    });

    normalizedTree.push({
      title: secTitle,
      status: SYLLABUS_STATUSES.includes(sec?.status) ? sec.status : 'Not Started',
      targetDate: String(sec?.targetDate || '').trim(),
      notes: String(sec?.notes || '').trim(),
      topics
    });
  });

  return {
    valid: errors.length === 0 && normalizedTree.length > 0,
    errors,
    trackName: String(parsed.trackName || parsed.title || 'Imported Syllabus').trim(),
    examDate: String(parsed.examDate || '').trim(),
    targetScore: String(parsed.targetScore || '').trim(),
    previewCounts,
    tree: normalizedTree
  };
}

export async function commitImportedSyllabus(validated, { targetTrackId = '' } = {}) {
  let trackId = targetTrackId;
  if (!trackId) {
    const created = await createTrack({
      name: validated.trackName,
      examDate: validated.examDate,
      targetScore: validated.targetScore
    });
    trackId = created.id;
  }

  const now = Date.now();
  const rows = [];

  validated.tree.forEach((sec, sIdx) => {
    const secId = uid('syl');
    rows.push({
      id: secId, trackId, parentId: '', title: sec.title, status: sec.status,
      targetDate: sec.targetDate, notes: sec.notes, revisionHistory: [], order: sIdx, createdAt: now
    });

    sec.topics.forEach((tp, tIdx) => {
      const tpId = uid('syl');
      rows.push({
        id: tpId, trackId, parentId: secId, title: tp.title, status: tp.status,
        targetDate: tp.targetDate, notes: tp.notes, revisionHistory: [], order: tIdx, createdAt: now
      });

      tp.subtopics.forEach((sub, subIdx) => {
        rows.push({
          id: uid('syl'), trackId, parentId: tpId, title: sub.title, status: sub.status,
          targetDate: sub.targetDate, notes: sub.notes, revisionHistory: [], order: subIdx, createdAt: now
        });
      });
    });
  });

  if (rows.length) await db.putMany('syllabus', rows);
  bus.emit('syllabus:changed', { trackId, importedCount: rows.length });
  return { trackId, nodeCount: rows.length };
}

export async function openSyllabusImporterModal(defaultTrackId = '') {
  const tracks = await listTracks();
  let validated = null;

  openModal({
    title: 'AI Syllabus JSON Importer',
    bodyHTML: `
      <div class="field">
        <label class="field-label" for="syi-exam-name">Exam / Track Name (for AI Prompt)</label>
        <input id="syi-exam-name" class="input" type="text" value="UPSC ESE (EE) Prelims &amp; Mains" />
      </div>

      <div class="tt-step-head">
        <strong>1. Copy Syllabus Extraction Prompt</strong>
        <button type="button" class="btn btn-secondary btn-sm" id="syi-copy-prompt">Copy Prompt</button>
      </div>
      <textarea id="syi-prompt-box" class="textarea mono-small" rows="4" readonly></textarea>

      <div class="field" style="margin-top:12px">
        <label class="field-label" for="syi-target-track">Import Destination</label>
        <select id="syi-target-track" class="select">
          <option value="">Create New Exam Track from JSON</option>
          ${tracks
            .map(
              (t) =>
                `<option value="${escapeHTML(t.id)}" ${t.id === defaultTrackId ? 'selected' : ''}>Append to existing track: ${escapeHTML(t.name)}</option>`
            )
            .join('')}
        </select>
      </div>

      <div class="field">
        <label class="field-label" for="syi-json-in">2. Paste Syllabus JSON</label>
        <textarea id="syi-json-in" class="textarea mono-small" rows="6" placeholder='{"trackName":"TSPSC AE","sections":[...]}'></textarea>
      </div>

      <div id="syi-errors" class="tt-error-list"></div>
      <div id="syi-preview" class="imp-preview" hidden></div>

      <div class="action-row">
        <button type="button" class="btn btn-secondary btn-sm" id="syi-validate-btn">Validate JSON</button>
        <button type="button" class="btn btn-primary btn-sm" id="syi-commit-btn" disabled>Import Syllabus Tree</button>
      </div>
    `,
    onMount: (card, close) => {
      card.style.width = 'min(740px, 100%)';
      const nameInp = card.querySelector('#syi-exam-name');
      const promptBox = card.querySelector('#syi-prompt-box');
      const jsonIn = card.querySelector('#syi-json-in');
      const errEl = card.querySelector('#syi-errors');
      const prevEl = card.querySelector('#syi-preview');
      const commitBtn = card.querySelector('#syi-commit-btn');
      const targetSel = card.querySelector('#syi-target-track');

      const refreshPrompt = () => {
        promptBox.value = buildSyllabusPrompt(nameInp.value.trim() || 'Competitive Exam');
      };
      refreshPrompt();
      nameInp.addEventListener('input', refreshPrompt);

      card.querySelector('#syi-copy-prompt').onclick = async () => {
        await navigator.clipboard.writeText(promptBox.value).catch(() => {});
        toast('Syllabus prompt copied', 'success');
      };

      card.querySelector('#syi-validate-btn').onclick = () => {
        const res = validateSyllabusJSON(jsonIn.value);
        if (!res.valid) {
          validated = null;
          commitBtn.disabled = true;
          prevEl.hidden = true;
          errEl.innerHTML = res.errors.map((e) => `<div>${escapeHTML(e)}</div>`).join('');
          return;
        }
        validated = res;
        errEl.innerHTML = '';
        commitBtn.disabled = false;
        prevEl.hidden = false;
        prevEl.innerHTML = `<strong>Valid Syllabus:</strong> ${escapeHTML(res.trackName)} · ${res.previewCounts.sections} sections · ${res.previewCounts.topics} topics · ${res.previewCounts.subtopics} subtopics`;
      };

      commitBtn.onclick = async () => {
        if (!validated) return;
        const { nodeCount } = await commitImportedSyllabus(validated, { targetTrackId: targetSel.value });
        toast(`Imported ${nodeCount} syllabus nodes`, 'success');
        close();
      };
    },
    actions: [{ label: 'Close', className: 'btn-ghost', onClick: (close) => close() }]
  });
}
