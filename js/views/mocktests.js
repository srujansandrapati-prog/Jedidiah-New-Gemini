import { db } from '../core/db.js';
import { bus } from '../core/bus.js';
import { escapeHTML, formatDuration } from '../core/util.js';
import { openModal, confirmDialog, toast, emptyStateHTML, captureInputFocus } from '../core/ui.js';
import { openQuestionImporterModal, importSampleGateEETest } from '../question-importer.js';
import {
  listExamDiagrams,
  getDiagramUrl,
  deleteDiagram,
  deleteAllExamDiagrams,
  importDiagramsFromZip,
  importDiagramImages
} from '../diagrams.js';
import {
  getActiveExamDraft,
  discardActiveExamDraft,
  startExamSession,
  openAttemptReview
} from '../exam-engine.js';

async function openDiagramManagerModal(exam) {
  async function renderManager(card) {
    const list = await listExamDiagrams(exam.id);
    const body = card.querySelector('#dm-body');

    const thumbs = await Promise.all(
      list.map(async (d) => ({ ...d, url: await getDiagramUrl(exam.id, d.key) }))
    );

    body.innerHTML = `
      <div class="action-row" style="margin-top:0">
        <label class="btn btn-secondary btn-sm">Upload ZIP<input id="dm-zip" type="file" accept=".zip" hidden /></label>
        <label class="btn btn-primary btn-sm">Upload Images<input id="dm-imgs" type="file" accept="image/*" multiple hidden /></label>
        <span class="muted-small" style="align-self:center">${list.length} cached WebP diagrams</span>
      </div>

      ${
        thumbs.length
          ? `<div class="diagram-grid">
              ${thumbs
                .map(
                  (d) => `
                <div class="diagram-thumb-card">
                  <img src="${d.url || ''}" alt="${escapeHTML(d.key)}" />
                  <strong style="font-size:12px; word-break:break-all">[IMG:${escapeHTML(d.key)}]</strong>
                  <div style="display:flex; justify-content:space-between; align-items:center">
                    <span class="muted-small">${Math.max(1, Math.round((d.size || 0) / 1024))} KB</span>
                    <button type="button" class="btn btn-ghost btn-sm" data-dm-del="${escapeHTML(d.key)}">✕</button>
                  </div>
                </div>
              `
                )
                .join('')}
            </div>`
          : `<p class="muted-note" style="margin-top:14px">No diagrams cached for this exam yet. Upload a ZIP or image files matching your [IMG:key] tokens.</p>`
      }
    `;

    body.querySelector('#dm-zip').onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const { count } = await importDiagramsFromZip(exam.id, file);
        toast(`Imported ${count} WebP diagrams`, 'success');
        renderManager(card);
      } catch (err) {
        toast(err.message, 'error');
      }
    };

    body.querySelector('#dm-imgs').onchange = async (e) => {
      const { count } = await importDiagramImages(exam.id, e.target.files);
      toast(`Cached ${count} WebP images`, 'success');
      renderManager(card);
    };

    body.querySelectorAll('[data-dm-del]').forEach((btn) => {
      btn.onclick = async () => {
        await deleteDiagram(exam.id, btn.dataset.dmDel);
        renderManager(card);
      };
    });
  }

  openModal({
    title: `Diagram Manager — ${exam.title}`,
    bodyHTML: '<div id="dm-body">Loading...</div>',
    onMount: (card) => {
      card.style.width = 'min(740px, 100%)';
      renderManager(card);
    },
    actions: [{ label: 'Close', className: 'btn-ghost', onClick: (close) => close() }]
  });
}

async function openAttemptsModal(exam) {
  const attempts = (await db.getByIndex('attempts', 'examId', exam.id))
    .sort((a, b) => (b.submittedAt || 0) - (a.submittedAt || 0));

  openModal({
    title: `Attempt History — ${exam.title}`,
    bodyHTML: attempts.length
      ? `<div class="slot-list">
          ${attempts
            .map(
              (a) => `
            <div class="slot-row">
              <div class="slot-main-col">
                <div class="slot-title-line">
                  <strong>Score: ${a.totalScore} / ${a.maxScore} (${a.percentage}%)</strong>
                  <span class="badge badge-blue">${escapeHTML((a.mode || 'full').toUpperCase())}</span>
                </div>
                <div class="slot-meta-line">
                  <span>Accuracy ${a.accuracy}%</span>
                  <span>· ${a.correctCount}✓ ${a.incorrectCount}✗ ${a.unattemptedCount}−</span>
                  <span>· ⏱ ${formatDuration(a.totalTimeSec)}</span>
                  <span>· ${new Date(a.submittedAt).toLocaleDateString()}</span>
                </div>
              </div>
              <button type="button" class="btn btn-primary btn-sm" data-open-rev="${escapeHTML(a.id)}">Review</button>
            </div>
          `
            )
            .join('')}
        </div>`
      : '<p class="muted-note">No attempts recorded yet for this exam.</p>',
    onMount: (card, close) => {
      card.querySelectorAll('[data-open-rev]').forEach((btn) => {
        btn.onclick = () => { close(); openAttemptReview(btn.dataset.openRev); };
      });
    },
    actions: [{ label: 'Close', className: 'btn-ghost', onClick: (close) => close() }]
  });
}

function openRetestPicker(exam, slotId = null) {
  openModal({
    title: `Launch Mode — ${exam.title}`,
    bodyHTML: `
      <p class="muted-note" style="margin-top:0; margin-bottom:14px">Choose how you want to take this mock test:</p>
      <div class="slot-list">
        <button type="button" class="btn btn-primary" data-mode="full">Full Test (Original Order)</button>
        <button type="button" class="btn btn-secondary" data-mode="randomized">Randomized Retest (Shuffled per Section)</button>
        <button type="button" class="btn btn-secondary" data-mode="incorrect">Incorrect &amp; Skipped Only (From Last Attempt)</button>
        <button type="button" class="btn btn-ghost" data-mode="bookmarked">Bookmarked Questions Only</button>
      </div>
    `,
    onMount: (card, close) => {
      card.querySelectorAll('[data-mode]').forEach((btn) => {
        btn.onclick = () => {
          close();
          startExamSession({ examId: exam.id, mode: btn.dataset.mode, slotId });
        };
      });
    },
    actions: [{ label: 'Cancel', className: 'btn-ghost', onClick: (close) => close() }]
  });
}

async function deleteExamCascade(examId) {
  const questions = await db.getByIndex('questions', 'examId', examId);
  for (const q of questions) await db.softDelete('questions', q.id);
  await deleteAllExamDiagrams(examId);
  await db.softDelete('exams', examId);
  bus.emit('exams:changed', { deleted: examId });
}

export async function mount({ viewEl, actionsEl, params }) {
  let searchQuery = '';
  let trackFilter = 'ALL';
  const linkedExamId = params?.examId || '';
  const linkedSlotId = params?.slotId || null;

  actionsEl.innerHTML = `
    <button type="button" class="btn btn-secondary btn-sm" id="btn-load-sample">+ Sample GATE EE</button>
    <button type="button" class="btn btn-primary btn-sm" id="btn-import-exam">+ Import Test</button>
  `;

  actionsEl.querySelector('#btn-import-exam').onclick = () => openQuestionImporterModal();
  actionsEl.querySelector('#btn-load-sample').onclick = async () => {
    const ex = await importSampleGateEETest();
    toast(`Loaded "${ex.title}"`, 'success');
  };

  async function render() {
    const restoreFocus = captureInputFocus(viewEl);
    const [exams, attempts, diagrams, draft] = await Promise.all([
      db.getAll('exams'),
      db.getAll('attempts'),
      db.getAll('diagrams'),
      getActiveExamDraft()
    ]);

    const sortedExams = exams.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const tracks = [...new Set(sortedExams.map((e) => e.track).filter(Boolean))];

    const attemptsByExam = new Map();
    for (const a of attempts) {
      if (!attemptsByExam.has(a.examId)) attemptsByExam.set(a.examId, []);
      attemptsByExam.get(a.examId).push(a);
    }

    const diagCountByExam = new Map();
    for (const d of diagrams) {
      diagCountByExam.set(d.examId, (diagCountByExam.get(d.examId) || 0) + 1);
    }

    const filtered = sortedExams.filter((ex) => {
      if (trackFilter !== 'ALL' && ex.track !== trackFilter) return false;
      if (searchQuery) {
        const hay = `${ex.title} ${ex.track} ${ex.subject}`.toLowerCase();
        if (!hay.includes(searchQuery.toLowerCase())) return false;
      }
      return true;
    });

    viewEl.innerHTML = `
      ${
        draft
          ? `<div class="resume-banner">
              <div>
                <strong>Unfinished Exam Detected: ${escapeHTML(draft.examTitle || 'Mock Test')}</strong>
                <div class="muted-small">Time left: ${formatDuration(draft.remainingSec)} · Saved ${new Date(draft.savedAt).toLocaleTimeString()}</div>
              </div>
              <div class="action-row" style="margin-top:0">
                <button type="button" class="btn btn-primary btn-sm" id="btn-resume-draft">Resume Exam</button>
                <button type="button" class="btn btn-ghost btn-sm" id="btn-discard-draft">Discard</button>
              </div>
            </div>`
          : ''
      }

      ${
        linkedSlotId
          ? `<div class="resume-banner" style="background:var(--success-100); border-color:var(--success-600)">
              <div>
                <strong>Launched from Today's Schedule Slot</strong>
                <div class="muted-small">Submitting your test will automatically log study time and mark your scheduled slot done.</div>
              </div>
            </div>`
          : ''
      }

      <div class="exam-toolbar">
        <input id="exam-search" class="input" type="search" placeholder="Search mock tests by title, track, or subject..." value="${escapeHTML(searchQuery)}" />
        <select id="exam-track-filter" class="select" style="width:auto; min-width:160px">
          <option value="ALL">All Tracks (${sortedExams.length})</option>
          ${tracks.map((tr) => `<option value="${escapeHTML(tr)}" ${trackFilter === tr ? 'selected' : ''}>${escapeHTML(tr)}</option>`).join('')}
        </select>
      </div>

      ${
        filtered.length
          ? `<div class="exam-grid">
              ${filtered
                .map((ex) => {
                  const exAttempts = (attemptsByExam.get(ex.id) || []).sort((a, b) => (b.submittedAt || 0) - (a.submittedAt || 0));
                  const latest = exAttempts[0] || null;
                  const diagCount = diagCountByExam.get(ex.id) || 0;
                  const isLinked = linkedExamId && linkedExamId === ex.id;

                  return `
                    <article class="card exam-card ${isLinked ? 'linked-highlight' : ''}">
                      <div class="card-header" style="margin-bottom:0">
                        <h3 class="card-title">${escapeHTML(ex.title)}</h3>
                        <span class="badge badge-blue">${escapeHTML(ex.track || 'Exam')}</span>
                      </div>

                      <div class="exam-card-meta">
                        <span>${ex.questionCount || 0} Questions</span>
                        <span>· ${ex.durationMinutes || 60} min</span>
                        <span>· ${diagCount} Diagrams</span>
                        ${ex.subject ? `<span>· ${escapeHTML(ex.subject)}</span>` : ''}
                      </div>

                      <div class="exam-card-stats">
                        <span>Attempts: <strong>${exAttempts.length}</strong></span>
                        <span>${latest ? `Last: <strong>${latest.totalScore}/${latest.maxScore} (${latest.accuracy}%)</strong>` : 'Not attempted yet'}</span>
                      </div>

                      <div class="action-row" style="margin-top:auto">
                        <button type="button" class="btn btn-primary btn-sm" data-start-exam="${escapeHTML(ex.id)}">Start CBT</button>
                        <button type="button" class="btn btn-secondary btn-sm" data-retest-exam="${escapeHTML(ex.id)}">Modes</button>
                        <button type="button" class="btn btn-ghost btn-sm" data-diag-exam="${escapeHTML(ex.id)}">Diagrams</button>
                        ${exAttempts.length ? `<button type="button" class="btn btn-ghost btn-sm" data-hist-exam="${escapeHTML(ex.id)}">History</button>` : ''}
                        <button type="button" class="btn btn-ghost btn-sm" data-del-exam="${escapeHTML(ex.id)}">Delete</button>
                      </div>
                    </article>
                  `;
                })
                .join('')}
            </div>`
          : emptyStateHTML(
              'Your Mock Test Library is Empty',
              'Import any GATE, ESE, or TSPSC test using the Two-Prompt AI Importer, or load the built-in GATE EE Mini-Mock.',
              `<button type="button" class="btn btn-primary btn-sm" id="empty-sample-btn">Load Sample GATE EE Test</button>
               <button type="button" class="btn btn-secondary btn-sm" id="empty-import-btn">Open AI Importer</button>`
            )
      }
    `;

    viewEl.querySelector('#btn-resume-draft')?.addEventListener('click', () => startExamSession({ resumeDraft: true }));

    viewEl.querySelector('#btn-discard-draft')?.addEventListener('click', async () => {
      const ok = await confirmDialog('Discard Unfinished Exam?', 'Your saved answers for this in-progress attempt will be cleared.');
      if (ok) { await discardActiveExamDraft(); render(); }
    });

    viewEl.querySelector('#exam-search')?.addEventListener('input', (e) => {
      searchQuery = e.target.value;
      render();
    });

    viewEl.querySelector('#exam-track-filter')?.addEventListener('change', (e) => {
      trackFilter = e.target.value;
      render();
    });

    viewEl.querySelector('#empty-sample-btn')?.addEventListener('click', async () => {
      await importSampleGateEETest();
      toast('Sample GATE EE test loaded!', 'success');
    });

    viewEl.querySelector('#empty-import-btn')?.addEventListener('click', () => openQuestionImporterModal());

    const byId = new Map(sortedExams.map((e) => [e.id, e]));
    viewEl.querySelectorAll('[data-start-exam]').forEach((btn) => {
      btn.onclick = () => startExamSession({ examId: btn.dataset.startExam, mode: 'full', slotId: linkedSlotId });
    });
    viewEl.querySelectorAll('[data-retest-exam]').forEach((btn) => {
      btn.onclick = () => { const ex = byId.get(btn.dataset.retestExam); if (ex) openRetestPicker(ex, linkedSlotId); };
    });
    viewEl.querySelectorAll('[data-diag-exam]').forEach((btn) => {
      btn.onclick = () => { const ex = byId.get(btn.dataset.diagExam); if (ex) openDiagramManagerModal(ex); };
    });
    viewEl.querySelectorAll('[data-hist-exam]').forEach((btn) => {
      btn.onclick = () => { const ex = byId.get(btn.dataset.histExam); if (ex) openAttemptsModal(ex); };
    });
    viewEl.querySelectorAll('[data-del-exam]').forEach((btn) => {
      btn.onclick = async () => {
        const ex = byId.get(btn.dataset.delExam);
        if (!ex) return;
        const ok = await confirmDialog('Delete Mock Exam', `Delete "${ex.title}", all its questions, and cached diagrams?`);
        if (ok) { await deleteExamCascade(ex.id); toast('Exam deleted', 'success'); }
      };
    });

    restoreFocus();
  }

  await render();

  const unsubs = [
    bus.on('exams:changed', render),
    bus.on('attempts:changed', render),
    bus.on('diagrams:changed', render),
    bus.on('exam-draft:changed', render)
  ];

  return () => unsubs.forEach((off) => off());
}
