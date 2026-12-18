import { db } from '../core/db.js';
import { bus } from '../core/bus.js';
import { escapeHTML, formatDuration, todayISO } from '../core/util.js';
import { openModal, confirmDialog, toast, emptyStateHTML, captureInputFocus } from '../core/ui.js';
import { startTimer } from '../timers.js';
import { renderRichHTML, hydrateRichContent } from '../rich-content.js';
import {
  SYLLABUS_STATUSES,
  listTracks,
  getActiveTrackId,
  setActiveTrackId,
  createTrack,
  deleteTrackCascade,
  getTrackNodes,
  buildSyllabusTree,
  createSyllabusNode,
  updateSyllabusNode,
  deleteSyllabusNodeCascade,
  computeSyllabusSummary,
  seedStarterGateEETrack
} from '../syllabus.js';
import { openSyllabusImporterModal } from '../syllabus-importer.js';
import {
  listMistakes,
  addManualMistake,
  updateMistake,
  markMistakeReviewed,
  deleteMistake,
  getMistakeStats
} from '../mistakes.js';
import {
  listFormulas,
  saveFormulaCard,
  toggleFormulaMastered,
  deleteFormulaCard,
  seedStarterEEFormulas,
  openFormulaDrillModal
} from '../formulas.js';
import {
  logManualStudySession,
  deleteStudySession,
  getDailyGoalMinutes,
  setDailyGoalMinutes,
  getStudyMinutesByNode,
  deriveWeakAreas,
  listInsights,
  saveInsight,
  logExternalTest,
  deleteInsight
} from '../study-log.js';
import { getAnalyticsSnapshot, renderAnalyticsCharts, destroyAllCharts } from '../analytics.js';

const VALID_TABS = new Set(['analytics', 'syllabus', 'mistakes', 'formulas', 'studylog']);

const STATUS_CLASS = {
  'Not Started': 'badge-subtle-dark',
  'In Progress': 'badge-blue',
  'Completed': 'badge-green',
  'Needs Revision': 'badge-warn',
  'Mastered': 'badge-mastered'
};

function openNewTrackModal() {
  openModal({
    title: 'New Exam Track Workspace',
    bodyHTML: `
      <div class="field">
        <label class="field-label" for="trk-name">Exam Name</label>
        <input id="trk-name" class="input" type="text" placeholder="e.g., GATE EE 2027 / UPSC ESE / TSPSC AE" />
      </div>
      <div class="grid-2">
        <div class="field">
          <label class="field-label" for="trk-date">Target Exam Date (optional)</label>
          <input id="trk-date" class="input" type="date" />
        </div>
        <div class="field">
          <label class="field-label" for="trk-score">Target Score</label>
          <input id="trk-score" class="input" type="text" placeholder="e.g., 75+ / 100" />
        </div>
      </div>
      <div class="field">
        <label class="field-label" for="trk-desc">Notes</label>
        <textarea id="trk-desc" class="textarea" rows="2"></textarea>
      </div>
    `,
    actions: [
      { label: 'Cancel', className: 'btn-ghost', onClick: (close) => close() },
      {
        label: 'Create Track',
        className: 'btn-primary',
        onClick: async (close, card) => {
          const name = card.querySelector('#trk-name').value.trim();
          if (!name) return toast('Enter an exam name', 'error');
          await createTrack({
            name,
            examDate: card.querySelector('#trk-date').value,
            targetScore: card.querySelector('#trk-score').value,
            description: card.querySelector('#trk-desc').value
          });
          toast(`Created track "${name}"`, 'success');
          close();
        }
      }
    ]
  });
}

function openNodeModal({ trackId, parentId = '', existing = null }) {
  openModal({
    title: existing ? `Edit Node — ${existing.title}` : parentId ? 'Add Child Topic / Subtopic' : 'Add Subject / Section',
    bodyHTML: `
      <div class="field">
        <label class="field-label" for="sn-title">Title</label>
        <input id="sn-title" class="input" type="text" placeholder="e.g., Symmetrical Faults" value="${escapeHTML(existing?.title || '')}" />
      </div>
      <div class="grid-2">
        <div class="field">
          <label class="field-label" for="sn-status">Status</label>
          <select id="sn-status" class="select">
            ${SYLLABUS_STATUSES.map((s) => `<option value="${s}" ${(existing?.status || 'Not Started') === s ? 'selected' : ''}>${s}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field-label" for="sn-target">Target Date</label>
          <input id="sn-target" class="input" type="date" value="${escapeHTML(existing?.targetDate || '')}" />
        </div>
      </div>
      <div class="field">
        <label class="field-label" for="sn-notes">Study Notes / Book References</label>
        <textarea id="sn-notes" class="textarea" rows="3" placeholder="Key chapters, PYQ ranges, weak points...">${escapeHTML(existing?.notes || '')}</textarea>
      </div>
      ${
        existing
          ? `
        <div class="alarm-box">
          <label class="check-inline">
            <input id="sn-log-rev" type="checkbox" />
            <strong>Log a Revision Entry Today</strong>
          </label>
          <input id="sn-rev-note" class="input" style="margin-top:8px" type="text" placeholder="Revision note (e.g., Solved 30 PYQs)" />
          ${
            existing.revisionHistory?.length
              ? `<div class="rev-hist-list">
                  <div class="field-label" style="margin-top:10px">Revision History (${existing.revisionHistory.length})</div>
                  ${existing.revisionHistory
                    .slice(0, 6)
                    .map((r) => `<div class="muted-small">• ${escapeHTML(r.date)} [${escapeHTML(r.status)}] — ${escapeHTML(r.note)}</div>`)
                    .join('')}
                </div>`
              : ''
          }
        </div>
      `
          : ''
      }
    `,
    actions: [
      { label: 'Cancel', className: 'btn-ghost', onClick: (close) => close() },
      {
        label: existing ? 'Save Node' : 'Add Node',
        className: 'btn-primary',
        onClick: async (close, card) => {
          try {
            const title = card.querySelector('#sn-title').value.trim();
            if (!title) return toast('Enter a title', 'error');
            const status = card.querySelector('#sn-status').value;
            const targetDate = card.querySelector('#sn-target').value;
            const notes = card.querySelector('#sn-notes').value;

            if (existing) {
              const logRevision = card.querySelector('#sn-log-rev')?.checked;
              const revisionNote = card.querySelector('#sn-rev-note')?.value || '';
              await updateSyllabusNode(existing.id, { title, status, targetDate, notes, logRevision, revisionNote });
              toast('Syllabus node updated', 'success');
            } else {
              await createSyllabusNode({ trackId, parentId, title, status, targetDate, notes });
              toast('Syllabus node added', 'success');
            }
            close();
          } catch (err) {
            toast(err.message, 'error');
          }
        }
      }
    ]
  });
}

function openMistakeModal(existing = null) {
  openModal({
    title: existing ? 'Edit Mistake Entry' : 'Add Manual Mistake Entry',
    bodyHTML: `
      <div class="field">
        <label class="field-label" for="ms-topic">Topic / Subject</label>
        <input id="ms-topic" class="input" type="text" placeholder="e.g., Control Systems" value="${escapeHTML(existing?.topic || '')}" />
      </div>
      <div class="field">
        <label class="field-label" for="ms-prompt">Question / Mistake Summary</label>
        <textarea id="ms-prompt" class="textarea" rows="3" placeholder="What question or concept did you miss?">${escapeHTML(existing?.prompt || '')}</textarea>
      </div>
      <div class="field">
        <label class="field-label" for="ms-answer">Correct Answer / Key Fix (used in Strict Alarm recall)</label>
        <input id="ms-answer" class="input" type="text" placeholder="e.g., K = 48 or short voltage sources" value="${escapeHTML(existing?.answer || '')}" />
      </div>
      <div class="field">
        <label class="field-label" for="ms-note">Personal Fix Note</label>
        <textarea id="ms-note" class="textarea" rows="2" placeholder="Why did it happen? Careless sign error? Missing formula?">${escapeHTML(existing?.note || '')}</textarea>
      </div>
      <div class="field">
        <label class="field-label" for="ms-tags">Tags (comma separated)</label>
        <input id="ms-tags" class="input" type="text" placeholder="silly-error, GATE, sign" value="${escapeHTML((existing?.tags || []).join(', '))}" />
      </div>
    `,
    actions: [
      { label: 'Cancel', className: 'btn-ghost', onClick: (close) => close() },
      {
        label: existing ? 'Update Mistake' : 'Save Mistake',
        className: 'btn-primary',
        onClick: async (close, card) => {
          try {
            const payload = {
              topic: card.querySelector('#ms-topic').value,
              prompt: card.querySelector('#ms-prompt').value,
              answer: card.querySelector('#ms-answer').value,
              note: card.querySelector('#ms-note').value,
              tags: card.querySelector('#ms-tags').value
            };
            if (existing) {
              await updateMistake(existing.id, payload);
              toast('Mistake updated', 'success');
            } else {
              await addManualMistake(payload);
              toast('Added to Mistake Log', 'success');
            }
            close();
          } catch (err) {
            toast(err.message, 'error');
          }
        }
      }
    ]
  });
}

function openFormulaModal(existing = null) {
  openModal({
    title: existing ? 'Edit Formula Card' : 'New Formula Card',
    bodyHTML: `
      <div class="grid-2">
        <div class="field">
          <label class="field-label" for="fm-title">Formula Name</label>
          <input id="fm-title" class="input" type="text" placeholder="e.g., Surge Impedance" value="${escapeHTML(existing?.title || '')}" />
        </div>
        <div class="field">
          <label class="field-label" for="fm-topic">Subject / Topic</label>
          <input id="fm-topic" class="input" type="text" placeholder="e.g., Power Systems" value="${escapeHTML(existing?.topic || '')}" />
        </div>
      </div>
      <div class="field">
        <label class="field-label" for="fm-expr">Formula Expression (LaTeX $...$ supported)</label>
        <input id="fm-expr" class="input mono-small" type="text" placeholder="e.g., $Z_c = \\sqrt{L/C}$" value="${escapeHTML(existing?.expression || '')}" />
      </div>
      <div class="field">
        <label class="field-label" for="fm-hint">Recall Hint (optional)</label>
        <input id="fm-hint" class="input" type="text" placeholder="Units or memory trigger" value="${escapeHTML(existing?.hint || '')}" />
      </div>
      <div class="field">
        <label class="field-label" for="fm-notes">Conditions / Notes</label>
        <textarea id="fm-notes" class="textarea" rows="2" placeholder="Assumptions, edge cases, typical traps">${escapeHTML(existing?.notes || '')}</textarea>
      </div>
    `,
    actions: [
      { label: 'Cancel', className: 'btn-ghost', onClick: (close) => close() },
      {
        label: existing ? 'Save Formula' : 'Add Formula Card',
        className: 'btn-primary',
        onClick: async (close, card) => {
          try {
            await saveFormulaCard({
              id: existing?.id,
              title: card.querySelector('#fm-title').value,
              topic: card.querySelector('#fm-topic').value,
              expression: card.querySelector('#fm-expr').value,
              hint: card.querySelector('#fm-hint').value,
              notes: card.querySelector('#fm-notes').value
            });
            toast('Formula card saved', 'success');
            close();
          } catch (err) {
            toast(err.message, 'error');
          }
        }
      }
    ]
  });
}

export async function mount({ viewEl, actionsEl, params }) {
  let activeTab = VALID_TABS.has(params?.tab)
    ? params.tab
    : params?.nodeId || params?.trackId
    ? 'syllabus'
    : 'analytics';

  let activeTrackId = params?.trackId || (await getActiveTrackId());
  const highlightNodeId = params?.nodeId || '';
  const linkedSlotId = params?.slotId || null;

  let mistakeTopic = 'ALL';
  let mistakeOnlyDue = false;
  let mistakeSearch = '';

  let formulaTopic = 'ALL';
  let formulaSearch = '';

  const collapsedNodes = new Set();

  function renderTopActions() {
    if (activeTab === 'syllabus') {
      actionsEl.innerHTML = `
        <button type="button" class="btn btn-secondary btn-sm" id="act-syl-import">AI Syllabus Importer</button>
        <button type="button" class="btn btn-primary btn-sm" id="act-new-track">+ Exam Track</button>
      `;
      actionsEl.querySelector('#act-syl-import').onclick = () => openSyllabusImporterModal(activeTrackId || '');
      actionsEl.querySelector('#act-new-track').onclick = () => openNewTrackModal();
    } else if (activeTab === 'mistakes') {
      actionsEl.innerHTML = `<button type="button" class="btn btn-primary btn-sm" id="act-add-mistake">+ Add Mistake</button>`;
      actionsEl.querySelector('#act-add-mistake').onclick = () => openMistakeModal(null);
    } else if (activeTab === 'formulas') {
      actionsEl.innerHTML = `
        <button type="button" class="btn btn-secondary btn-sm" id="act-drill-formulas">Flashcard Drill</button>
        <button type="button" class="btn btn-primary btn-sm" id="act-add-formula">+ Add Formula</button>
      `;
      actionsEl.querySelector('#act-add-formula').onclick = () => openFormulaModal(null);
      actionsEl.querySelector('#act-drill-formulas').onclick = async () => {
        const cards = await listFormulas({ topic: formulaTopic, search: formulaSearch });
        openFormulaDrillModal(cards);
      };
    } else {
      actionsEl.innerHTML = `<button type="button" class="btn btn-secondary btn-sm" id="act-syl-import">AI Syllabus Importer</button>`;
      actionsEl.querySelector('#act-syl-import').onclick = () => openSyllabusImporterModal(activeTrackId || '');
    }
  }

  function renderTreeHTML(nodes, minutesByNode, depth = 0) {
    return nodes
      .map((node) => {
        const hasChildren = node.children.length > 0;
        const isCollapsed = collapsedNodes.has(node.id);
        const mins = Math.round(minutesByNode.get(node.id) || 0);
        const isHighlighted = highlightNodeId && highlightNodeId === node.id;

        return `
          <div class="syl-node depth-${Math.min(depth, 2)} ${isHighlighted ? 'highlighted' : ''}">
            <div class="syl-node-row">
              <div class="syl-node-left">
                ${
                  hasChildren
                    ? `<button type="button" class="syl-toggle-btn" data-syl-toggle="${escapeHTML(node.id)}">${isCollapsed ? '▸' : '▾'}</button>`
                    : `<span class="syl-leaf-dot">•</span>`
                }
                <div class="syl-node-info">
                  <div class="syl-node-title-line">
                    <strong class="syl-node-title">${escapeHTML(node.title)}</strong>
                    ${node.targetDate ? `<span class="muted-small">Target: ${escapeHTML(node.targetDate)}</span>` : ''}
                    ${mins > 0 ? `<span class="badge badge-blue">${mins}m studied</span>` : ''}
                    ${node.revisionHistory?.length ? `<span class="muted-small">${node.revisionHistory.length} rev</span>` : ''}
                  </div>
                  ${node.notes ? `<div class="muted-small">${escapeHTML(node.notes)}</div>` : ''}
                </div>
              </div>

              <div class="syl-node-actions">
                <select class="syl-status-sel ${STATUS_CLASS[node.status] || ''}" data-syl-status="${escapeHTML(node.id)}">
                  ${SYLLABUS_STATUSES.map((s) => `<option value="${s}" ${node.status === s ? 'selected' : ''}>${s}</option>`).join('')}
                </select>
                <button type="button" class="btn btn-ghost btn-sm" data-syl-timer="${escapeHTML(node.id)}" title="Start Study Timer">▶</button>
                ${depth < 2 ? `<button type="button" class="btn btn-ghost btn-sm" data-syl-addchild="${escapeHTML(node.id)}" title="Add Sub-item">+</button>` : ''}
                <button type="button" class="btn btn-ghost btn-sm" data-syl-edit="${escapeHTML(node.id)}">Edit</button>
                <button type="button" class="btn btn-ghost btn-sm" data-syl-del="${escapeHTML(node.id)}">✕</button>
              </div>
            </div>

            ${hasChildren && !isCollapsed ? `<div class="syl-children">${renderTreeHTML(node.children, minutesByNode, depth + 1)}</div>` : ''}
          </div>
        `;
      })
      .join('');
  }

  async function render() {
    const restoreFocus = captureInputFocus(viewEl);
    destroyAllCharts();
    renderTopActions();

    const [tracks, mistakeStats] = await Promise.all([listTracks(), getMistakeStats()]);
    if (!activeTrackId || !tracks.some((t) => t.id === activeTrackId)) {
      activeTrackId = tracks[0]?.id || null;
    }

    const tabsHTML = `
      <div class="subtab-bar">
        <button type="button" class="subtab-btn ${activeTab === 'analytics' ? 'active' : ''}" data-ptab="analytics">Analytics</button>
        <button type="button" class="subtab-btn ${activeTab === 'syllabus' ? 'active' : ''}" data-ptab="syllabus">Syllabus Tree</button>
        <button type="button" class="subtab-btn ${activeTab === 'mistakes' ? 'active' : ''}" data-ptab="mistakes">
          Mistake Log ${mistakeStats.dueCount ? `<span class="badge badge-red">${mistakeStats.dueCount} due</span>` : ''}
        </button>
        <button type="button" class="subtab-btn ${activeTab === 'formulas' ? 'active' : ''}" data-ptab="formulas">Formula Cards</button>
        <button type="button" class="subtab-btn ${activeTab === 'studylog' ? 'active' : ''}" data-ptab="studylog">Study Log &amp; Insights</button>
      </div>
    `;

    let paneHTML = '';

    if (activeTab === 'analytics') {
      const [snap, weakAreas] = await Promise.all([
        getAnalyticsSnapshot(activeTrackId),
        deriveWeakAreas()
      ]);

      paneHTML = `
        <section class="kpi-strip">
          <div class="kpi-box">
            <span class="kpi-label">Mock Tests Taken</span>
            <strong class="kpi-val">${snap.attempts.length}</strong>
            <span class="kpi-sub">Avg Score: ${snap.avgPct}% · Accuracy: ${snap.avgAccuracy}%</span>
          </div>
          <div class="kpi-box">
            <span class="kpi-label">Syllabus Completion</span>
            <strong class="kpi-val">${snap.syllabusSummary.weightedPct}%</strong>
            <span class="kpi-sub">${snap.syllabusSummary.counts['Completed'] + snap.syllabusSummary.counts['Mastered']} / ${snap.syllabusSummary.total} leaf topics done</span>
          </div>
          <div class="kpi-box">
            <span class="kpi-label">Logged Study &amp; Recall</span>
            <strong class="kpi-val">${snap.totalStudyHours} hrs</strong>
            <span class="kpi-sub">${snap.mistakeCount} mistakes · ${snap.formulaCount} formulas</span>
          </div>
        </section>

        <div class="grid-2" style="margin-top:16px">
          <section class="card">
            <div class="card-header"><h3 class="card-title">Score &amp; Accuracy Progression</h3></div>
            <div class="chart-box">
              ${snap.attempts.length ? '<canvas id="chart-score-line"></canvas>' : '<p class="muted-note">Complete mock tests to plot your score trend.</p>'}
            </div>
          </section>

          <section class="card">
            <div class="card-header"><h3 class="card-title">Time per Question (Recent Attempts)</h3></div>
            <div class="chart-box">
              ${snap.attempts.length ? '<canvas id="chart-time-scatter"></canvas>' : '<p class="muted-note">Per-question timing scatter appears after your first mock.</p>'}
            </div>
          </section>

          <section class="card">
            <div class="card-header"><h3 class="card-title">Section Performance</h3></div>
            <div class="chart-box">
              ${snap.sectionPerformance.length ? '<canvas id="chart-section-bar"></canvas>' : '<p class="muted-note">No section stats recorded yet.</p>'}
            </div>
          </section>

          <section class="card">
            <div class="card-header"><h3 class="card-title">Syllabus Mastery Breakdown</h3></div>
            <div class="chart-box">
              ${snap.syllabusSummary.total ? '<canvas id="chart-syllabus-donut"></canvas>' : '<p class="muted-note">Create or import a syllabus track to see mastery breakdown.</p>'}
            </div>
          </section>
        </div>

        <div class="grid-2" style="margin-top:16px">
          <section class="card">
            <div class="card-header">
              <h3 class="card-title">14-Day Study Activity</h3>
              <span class="muted-small">${snap.study14.totalMinutes} min in 14 days</span>
            </div>
            <div class="chart-box"><canvas id="chart-study-14d"></canvas></div>
          </section>

          <section class="card">
            <div class="card-header">
              <h3 class="card-title">Derived Weak Areas</h3>
              <span class="muted-small">Topics under 75% accuracy</span>
            </div>
            ${
              weakAreas.length
                ? `<div class="slot-list">
                    ${weakAreas
                      .slice(0, 8)
                      .map(
                        (w) => `
                      <div class="weak-row">
                        <div>
                          <strong>${escapeHTML(w.topic)}</strong>
                          <div class="muted-small">${w.correct}✓ · ${w.incorrect}✗ · ${w.unattempted}− · Avg ${w.avgTimeSec}s/Q</div>
                        </div>
                        <span class="badge ${w.accuracy < 50 ? 'badge-red' : 'badge-warn'}">${w.accuracy}% acc</span>
                      </div>
                    `
                      )
                      .join('')}
                  </div>`
                : '<p class="muted-note">No weak areas flagged yet. Attempt mock tests to auto-detect weak topics.</p>'
            }
          </section>
        </div>
      `;

      viewEl.innerHTML = tabsHTML + paneHTML;
      bindTabSwitchers();
      await renderAnalyticsCharts(viewEl, snap);
      return;
    }

    if (activeTab === 'syllabus') {
      const currentTrack = tracks.find((t) => t.id === activeTrackId) || null;
      const [flatNodes, minutesByNode] = currentTrack
        ? await Promise.all([getTrackNodes(currentTrack.id), getStudyMinutesByNode()])
        : [[], new Map()];
      const tree = buildSyllabusTree(flatNodes);
      const summary = computeSyllabusSummary(flatNodes);

      paneHTML = currentTrack
        ? `
          <section class="card">
            <div class="today-header-row" style="margin-bottom:12px">
              <div>
                <div class="eyebrow">EXAM WORKSPACE</div>
                <h2 class="today-greeting">${escapeHTML(currentTrack.name)}</h2>
                <div class="muted-small">
                  ${currentTrack.examDate ? `Exam Date: ${escapeHTML(currentTrack.examDate)} · ` : ''}
                  ${currentTrack.targetScore ? `Target: ${escapeHTML(currentTrack.targetScore)} · ` : ''}
                  Progress: ${summary.weightedPct}% weighted (${summary.completedPct}% completed/mastered)
                </div>
              </div>

              <div class="action-row" style="margin-top:0">
                <select id="syl-track-select" class="select select-compact" style="width:auto">
                  ${tracks.map((t) => `<option value="${escapeHTML(t.id)}" ${t.id === currentTrack.id ? 'selected' : ''}>${escapeHTML(t.name)}</option>`).join('')}
                </select>
                <button type="button" class="btn btn-primary btn-sm" id="btn-add-root-node">+ Subject</button>
                <button type="button" class="btn btn-ghost btn-sm" id="btn-del-track">Delete Track</button>
              </div>
            </div>

            <div class="progress-bar"><div class="progress-fill" style="width:${summary.weightedPct}%"></div></div>
          </section>

          <section class="card" style="margin-top:16px">
            ${
              tree.length
                ? `<div class="syl-tree">${renderTreeHTML(tree, minutesByNode, 0)}</div>`
                : emptyStateHTML(
                    'No subjects in this track yet',
                    'Add subjects manually or paste a syllabus JSON using the AI Syllabus Importer.',
                    '<button type="button" class="btn btn-primary btn-sm" id="empty-add-subj">+ Add First Subject</button>'
                  )
            }
          </section>
        `
        : emptyStateHTML(
            'No Exam Syllabus Tracks Yet',
            'Start with the built-in GATE EE syllabus template, create a custom track (UPSC ESE / TSPSC), or import any syllabus via AI JSON.',
            `<button type="button" class="btn btn-primary btn-sm" id="btn-seed-gate">Load Starter GATE EE Syllabus</button>
             <button type="button" class="btn btn-secondary btn-sm" id="btn-empty-import-syl">AI Syllabus Importer</button>`
          );

      viewEl.innerHTML = tabsHTML + paneHTML;
      bindTabSwitchers();

      viewEl.querySelector('#btn-seed-gate')?.addEventListener('click', async () => {
        const trk = await seedStarterGateEETrack();
        activeTrackId = trk.id;
        toast('Starter GATE EE syllabus loaded!', 'success');
      });

      viewEl.querySelector('#btn-empty-import-syl')?.addEventListener('click', () => openSyllabusImporterModal(''));

      viewEl.querySelector('#syl-track-select')?.addEventListener('change', async (e) => {
        activeTrackId = e.target.value;
        await setActiveTrackId(activeTrackId);
      });

      viewEl.querySelector('#btn-add-root-node')?.addEventListener('click', () => {
        openNodeModal({ trackId: currentTrack.id, parentId: '' });
      });

      viewEl.querySelector('#empty-add-subj')?.addEventListener('click', () => {
        openNodeModal({ trackId: currentTrack.id, parentId: '' });
      });

      viewEl.querySelector('#btn-del-track')?.addEventListener('click', async () => {
        const ok = await confirmDialog('Delete Exam Track', `Delete "${currentTrack.name}" and all its syllabus nodes?`);
        if (ok) { await deleteTrackCascade(currentTrack.id); toast('Track deleted', 'success'); }
      });

      const nodeMap = new Map(flatNodes.map((n) => [n.id, n]));

      viewEl.querySelectorAll('[data-syl-toggle]').forEach((btn) => {
        btn.onclick = () => {
          const id = btn.dataset.sylToggle;
          if (collapsedNodes.has(id)) collapsedNodes.delete(id);
          else collapsedNodes.add(id);
          render();
        };
      });

      viewEl.querySelectorAll('[data-syl-status]').forEach((sel) => {
        sel.onchange = async () => updateSyllabusNode(sel.dataset.sylStatus, { status: sel.value });
      });

      viewEl.querySelectorAll('[data-syl-timer]').forEach((btn) => {
        btn.onclick = async () => {
          const node = nodeMap.get(btn.dataset.sylTimer);
          if (!node) return;
          await startTimer({
            title: `${currentTrack.name}: ${node.title}`,
            mode: 'countdown',
            targetMinutes: 45,
            slotId: linkedSlotId,
            trackId: currentTrack.id,
            nodeId: node.id,
            openFocus: true
          });
        };
      });

      viewEl.querySelectorAll('[data-syl-addchild]').forEach((btn) => {
        btn.onclick = () => openNodeModal({ trackId: currentTrack.id, parentId: btn.dataset.sylAddchild });
      });

      viewEl.querySelectorAll('[data-syl-edit]').forEach((btn) => {
        btn.onclick = () => {
          const node = nodeMap.get(btn.dataset.sylEdit);
          if (node) openNodeModal({ trackId: currentTrack.id, existing: node });
        };
      });

      viewEl.querySelectorAll('[data-syl-del]').forEach((btn) => {
        btn.onclick = async () => {
          const node = nodeMap.get(btn.dataset.sylDel);
          if (!node) return;
          const ok = await confirmDialog('Delete Syllabus Node', `Delete "${node.title}" and any child topics?`);
          if (ok) await deleteSyllabusNodeCascade(node.id);
        };
      });
      return;
    }

    if (activeTab === 'mistakes') {
      const mistakes = await listMistakes({ topic: mistakeTopic, onlyDue: mistakeOnlyDue, search: mistakeSearch });
      const now = Date.now();

      paneHTML = `
        <div class="exam-toolbar">
          <input id="mist-search" class="input" type="search" placeholder="Search mistakes, notes, or tags..." value="${escapeHTML(mistakeSearch)}" />
          <select id="mist-topic" class="select" style="width:auto; min-width:160px">
            <option value="ALL">All Topics (${mistakeStats.total})</option>
            ${mistakeStats.topics.map((t) => `<option value="${escapeHTML(t)}" ${mistakeTopic === t ? 'selected' : ''}>${escapeHTML(t)}</option>`).join('')}
          </select>
          <label class="check-inline">
            <input id="mist-due-only" type="checkbox" ${mistakeOnlyDue ? 'checked' : ''} />
            <span>Due Only (${mistakeStats.dueCount})</span>
          </label>
        </div>

        ${
          mistakes.length
            ? `<div class="slot-list">
                ${mistakes
                  .map((m) => {
                    const isDue = (m.nextDue || 0) <= now;
                    return `
                      <article class="card mistake-card ${isDue ? 'due' : ''}">
                        <div class="card-header" style="margin-bottom:8px">
                          <div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center">
                            <span class="badge badge-blue">${escapeHTML(m.topic || 'General')}</span>
                            <span class="badge badge-red">Missed ${m.wrongCount || 1}×</span>
                            <span class="badge ${isDue ? 'badge-warn' : 'badge-green'}">${isDue ? 'Due for Review' : `Next: ${new Date(m.nextDue).toLocaleDateString()}`}</span>
                            ${m.examTitle ? `<span class="muted-small">${escapeHTML(m.examTitle)}</span>` : ''}
                          </div>
                          <div style="display:flex; gap:6px">
                            <button type="button" class="btn btn-secondary btn-sm" data-m-rev="${escapeHTML(m.id)}">✓ Reviewed</button>
                            <button type="button" class="btn btn-ghost btn-sm" data-m-edit="${escapeHTML(m.id)}">Edit</button>
                            <button type="button" class="btn btn-ghost btn-sm" data-m-del="${escapeHTML(m.id)}">✕</button>
                          </div>
                        </div>

                        <div class="mistake-prompt">${renderRichHTML(m.prompt)}</div>
                        ${m.answer ? `<div class="muted-small" style="margin-top:6px"><strong>Answer / Fix:</strong> ${escapeHTML(m.answer)}</div>` : ''}
                        ${m.note ? `<div class="mistake-note-box">${escapeHTML(m.note)}</div>` : ''}
                        ${m.tags?.length ? `<div class="chip-row" style="margin-top:8px">${m.tags.map((tg) => `<span class="badge badge-subtle-dark">#${escapeHTML(tg)}</span>`).join('')}</div>` : ''}
                      </article>
                    `;
                  })
                  .join('')}
              </div>`
            : emptyStateHTML(
                'Mistake Log is Clear',
                'Wrong answers from Mock Tests are auto-captured here and automatically feed your Strict Alarm challenges. You can also add mistakes manually.',
                '<button type="button" class="btn btn-primary btn-sm" id="empty-add-mist">+ Add Manual Mistake</button>'
              )
        }
      `;

      viewEl.innerHTML = tabsHTML + paneHTML;
      bindTabSwitchers();

      viewEl.querySelector('#mist-search')?.addEventListener('input', (e) => { mistakeSearch = e.target.value; render(); });
      viewEl.querySelector('#mist-topic')?.addEventListener('change', (e) => { mistakeTopic = e.target.value; render(); });
      viewEl.querySelector('#mist-due-only')?.addEventListener('change', (e) => { mistakeOnlyDue = e.target.checked; render(); });
      viewEl.querySelector('#empty-add-mist')?.addEventListener('click', () => openMistakeModal(null));

      const map = new Map(mistakes.map((m) => [m.id, m]));
      viewEl.querySelectorAll('[data-m-rev]').forEach((btn) => {
        btn.onclick = async () => {
          const res = await markMistakeReviewed(btn.dataset.mRev, true);
          if (res) toast(`Scheduled next spaced review in ${res.nextIntervalDays} day(s)`, 'success');
        };
      });
      viewEl.querySelectorAll('[data-m-edit]').forEach((btn) => {
        btn.onclick = () => { const m = map.get(btn.dataset.mEdit); if (m) openMistakeModal(m); };
      });
      viewEl.querySelectorAll('[data-m-del]').forEach((btn) => {
        btn.onclick = async () => {
          const ok = await confirmDialog('Delete Mistake Entry', 'Remove this entry from your Mistake Log?');
          if (ok) await deleteMistake(btn.dataset.mDel);
        };
      });

      restoreFocus();
      await hydrateRichContent(viewEl, null);
      return;
    }

    if (activeTab === 'formulas') {
      const allFormulas = await db.getAll('formulas');
      const topics = [...new Set(allFormulas.map((f) => f.topic).filter(Boolean))].sort();
      const filtered = await listFormulas({ topic: formulaTopic, search: formulaSearch });

      paneHTML = `
        <div class="exam-toolbar">
          <input id="fm-search" class="input" type="search" placeholder="Search formulas by name, topic, or expression..." value="${escapeHTML(formulaSearch)}" />
          <select id="fm-topic-sel" class="select" style="width:auto; min-width:160px">
            <option value="ALL">All Topics (${allFormulas.length})</option>
            ${topics.map((t) => `<option value="${escapeHTML(t)}" ${formulaTopic === t ? 'selected' : ''}>${escapeHTML(t)}</option>`).join('')}
          </select>
        </div>

        ${
          filtered.length
            ? `<div class="exam-grid">
                ${filtered
                  .map(
                    (f) => `
                  <article class="card formula-card ${f.mastered ? 'mastered' : ''}">
                    <div class="card-header" style="margin-bottom:6px">
                      <span class="badge badge-blue">${escapeHTML(f.topic)}</span>
                      <button type="button" class="btn btn-ghost btn-sm" data-fm-master="${escapeHTML(f.id)}">${f.mastered ? '★ Mastered' : '☆ Active'}</button>
                    </div>
                    <h3 class="card-title">${escapeHTML(f.title)}</h3>
                    <div class="formula-expr-box">${renderRichHTML(f.expression)}</div>
                    ${f.notes ? `<p class="muted-small">${renderRichHTML(f.notes)}</p>` : ''}
                    <div class="action-row" style="margin-top:auto">
                      <button type="button" class="btn btn-ghost btn-sm" data-fm-edit="${escapeHTML(f.id)}">Edit</button>
                      <button type="button" class="btn btn-ghost btn-sm" data-fm-del="${escapeHTML(f.id)}">Delete</button>
                    </div>
                  </article>
                `
                  )
                  .join('')}
              </div>`
            : emptyStateHTML(
                'No Formula Cards Yet',
                'Formula cards support LaTeX math, flashcard drills, and automatically feed your Strict Alarm challenges.',
                `<button type="button" class="btn btn-primary btn-sm" id="btn-seed-formulas">Load 5 Starter EE Formulas</button>
                 <button type="button" class="btn btn-secondary btn-sm" id="btn-empty-formula">+ Add Formula Card</button>`
              )
        }
      `;

      viewEl.innerHTML = tabsHTML + paneHTML;
      bindTabSwitchers();

      viewEl.querySelector('#fm-search')?.addEventListener('input', (e) => { formulaSearch = e.target.value; render(); });
      viewEl.querySelector('#fm-topic-sel')?.addEventListener('change', (e) => { formulaTopic = e.target.value; render(); });
      viewEl.querySelector('#btn-seed-formulas')?.addEventListener('click', async () => {
        const count = await seedStarterEEFormulas();
        toast(`Loaded ${count} starter EE formula cards`, 'success');
      });
      viewEl.querySelector('#btn-empty-formula')?.addEventListener('click', () => openFormulaModal(null));

      const fMap = new Map(filtered.map((f) => [f.id, f]));
      viewEl.querySelectorAll('[data-fm-master]').forEach((btn) => {
        btn.onclick = () => toggleFormulaMastered(btn.dataset.fmMaster);
      });
      viewEl.querySelectorAll('[data-fm-edit]').forEach((btn) => {
        btn.onclick = () => { const f = fMap.get(btn.dataset.fmEdit); if (f) openFormulaModal(f); };
      });
      viewEl.querySelectorAll('[data-fm-del]').forEach((btn) => {
        btn.onclick = async () => {
          const ok = await confirmDialog('Delete Formula Card', 'Remove this formula card?');
          if (ok) await deleteFormulaCard(btn.dataset.fmDel);
        };
      });

      restoreFocus();
      await hydrateRichContent(viewEl, null);
      return;
    }

    const [dailyGoal, sessions, insights, externalTests] = await Promise.all([
      getDailyGoalMinutes(),
      db.getAll('sessions'),
      listInsights('insight'),
      listInsights('external-test')
    ]);
    const recentSessions = sessions.sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0)).slice(0, 15);

    paneHTML = `
      <div class="grid-2">
        <section class="card">
          <div class="card-header"><h3 class="card-title">Daily Goal &amp; Manual Study Log</h3></div>
          <form id="goal-form" class="inline-form">
            <label class="field-label" for="sl-goal-min">Daily Target (min)</label>
            <div style="display:flex; gap:8px">
              <input id="sl-goal-min" class="input" type="number" min="15" max="960" value="${dailyGoal}" />
              <button type="submit" class="btn btn-secondary btn-sm">Update Goal</button>
            </div>
          </form>

          <hr class="divider" />

          <form id="manual-sess-form">
            <div class="field">
              <label class="field-label" for="ms-sess-title">Log Offline Study Block</label>
              <input id="ms-sess-title" class="input" type="text" placeholder="e.g., Solved Made Easy Workbook Ch. 4" />
            </div>
            <div class="grid-2">
              <div class="field">
                <label class="field-label" for="ms-sess-min">Minutes</label>
                <input id="ms-sess-min" class="input" type="number" min="1" max="600" value="45" />
              </div>
              <div class="field">
                <label class="field-label" for="ms-sess-date">Date</label>
                <input id="ms-sess-date" class="input" type="date" value="${todayISO()}" />
              </div>
            </div>
            <button type="submit" class="btn btn-primary btn-sm">+ Log Session</button>
          </form>
        </section>

        <section class="card">
          <div class="card-header"><h3 class="card-title">External Mock Test Tracker</h3></div>
          <form id="ext-test-form">
            <div class="grid-2">
              <div class="field">
                <label class="field-label" for="et-plat">Platform</label>
                <input id="et-plat" class="input" type="text" placeholder="e.g., Made Easy / Ace / Testbook" />
              </div>
              <div class="field">
                <label class="field-label" for="et-name">Test Name</label>
                <input id="et-name" class="input" type="text" placeholder="Full Mock #3" />
              </div>
            </div>
            <div class="grid-3">
              <div class="field">
                <label class="field-label" for="et-score">Score</label>
                <input id="et-score" class="input" type="number" step="0.01" placeholder="62.33" />
              </div>
              <div class="field">
                <label class="field-label" for="et-max">Max Marks</label>
                <input id="et-max" class="input" type="number" value="100" />
              </div>
              <div class="field">
                <label class="field-label" for="et-rank">Rank (opt)</label>
                <input id="et-rank" class="input" type="text" placeholder="AIR 142" />
              </div>
            </div>
            <button type="submit" class="btn btn-primary btn-sm">+ Log External Test</button>
          </form>

          ${
            externalTests.length
              ? `<div class="slot-list" style="margin-top:12px">
                  ${externalTests
                    .slice(0, 6)
                    .map(
                      (t) => `
                    <div class="weak-row">
                      <div>
                        <strong>${escapeHTML(t.title)}</strong>
                        <div class="muted-small">${escapeHTML(t.meta?.testDate || t.date)} ${t.meta?.rank ? `· Rank: ${escapeHTML(t.meta.rank)}` : ''}</div>
                      </div>
                      <div style="display:flex; gap:6px; align-items:center">
                        <span class="badge badge-blue">${t.meta?.score ?? 0}/${t.meta?.maxScore ?? 100} (${t.meta?.percentage ?? 0}%)</span>
                        <button type="button" class="btn btn-ghost btn-sm" data-del-ins="${escapeHTML(t.id)}">✕</button>
                      </div>
                    </div>
                  `
                    )
                    .join('')}
                </div>`
              : ''
          }
        </section>
      </div>

      <div class="grid-2" style="margin-top:16px">
        <section class="card">
          <div class="card-header"><h3 class="card-title">Recent Study Sessions</h3></div>
          ${
            recentSessions.length
              ? `<div class="slot-list">
                  ${recentSessions
                    .map(
                      (s) => `
                    <div class="weak-row">
                      <div>
                        <strong>${escapeHTML(s.title)}</strong>
                        <div class="muted-small">${escapeHTML(s.date)} · ${escapeHTML(s.mode || 'timer')} · ${formatDuration(s.durationSec)}</div>
                      </div>
                      <button type="button" class="btn btn-ghost btn-sm" data-del-sess="${escapeHTML(s.id)}">✕</button>
                    </div>
                  `
                    )
                    .join('')}
                </div>`
              : '<p class="muted-note">No study sessions logged yet.</p>'
          }
        </section>

        <section class="card">
          <div class="card-header"><h3 class="card-title">Exam Insights &amp; Strategy Notes</h3></div>
          <form id="insight-form">
            <div class="field">
              <label class="field-label" for="ins-title">Insight Headline</label>
              <input id="ins-title" class="input" type="text" placeholder="e.g., Always attempt GA + 1-mark core first" />
            </div>
            <div class="field">
              <label class="field-label" for="ins-body">Details</label>
              <textarea id="ins-body" class="textarea" rows="2" placeholder="Pattern noticed during mock reviews..."></textarea>
            </div>
            <button type="submit" class="btn btn-secondary btn-sm">Save Insight</button>
          </form>

          ${
            insights.length
              ? `<div class="slot-list" style="margin-top:12px">
                  ${insights
                    .map(
                      (ins) => `
                    <div class="weak-row">
                      <div>
                        <strong>${escapeHTML(ins.title)}</strong>
                        ${ins.body ? `<div class="muted-small">${escapeHTML(ins.body)}</div>` : ''}
                      </div>
                      <button type="button" class="btn btn-ghost btn-sm" data-del-ins="${escapeHTML(ins.id)}">✕</button>
                    </div>
                  `
                    )
                    .join('')}
                </div>`
              : ''
          }
        </section>
      </div>
    `;

    viewEl.innerHTML = tabsHTML + paneHTML;
    bindTabSwitchers();

    viewEl.querySelector('#goal-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const val = Number(viewEl.querySelector('#sl-goal-min').value);
      await setDailyGoalMinutes(val);
      toast(`Daily study goal set to ${val} min`, 'success');
    });

    viewEl.querySelector('#manual-sess-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = viewEl.querySelector('#ms-sess-title').value.trim();
      const minutes = Number(viewEl.querySelector('#ms-sess-min').value);
      const date = viewEl.querySelector('#ms-sess-date').value;
      if (!title) return toast('Enter a study session title', 'error');
      await logManualStudySession({ title, minutes, date });
      toast(`Logged ${minutes} min`, 'success');
    });

    viewEl.querySelector('#ext-test-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const testName = viewEl.querySelector('#et-name').value.trim();
      if (!testName) return toast('Enter a test name', 'error');
      await logExternalTest({
        platformName: viewEl.querySelector('#et-plat').value,
        testName,
        score: viewEl.querySelector('#et-score').value,
        maxScore: viewEl.querySelector('#et-max').value,
        rank: viewEl.querySelector('#et-rank').value
      });
      toast('External test logged', 'success');
    });

    viewEl.querySelector('#insight-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = viewEl.querySelector('#ins-title').value.trim();
      if (!title) return toast('Enter an insight headline', 'error');
      await saveInsight({ title, body: viewEl.querySelector('#ins-body').value });
      toast('Insight saved', 'success');
    });

    viewEl.querySelectorAll('[data-del-sess]').forEach((btn) => {
      btn.onclick = () => deleteStudySession(btn.dataset.delSess);
    });
    viewEl.querySelectorAll('[data-del-ins]').forEach((btn) => {
      btn.onclick = () => deleteInsight(btn.dataset.delIns);
    });
  }

  function bindTabSwitchers() {
    viewEl.querySelectorAll('[data-ptab]').forEach((btn) => {
      btn.onclick = () => { activeTab = btn.dataset.ptab; render(); };
    });
  }

  await render();

  const unsubs = [
    bus.on('syllabus:changed', render),
    bus.on('mistakes:changed', render),
    bus.on('formulas:changed', render),
    bus.on('sessions:changed', render),
    bus.on('insights:changed', render),
    bus.on('attempts:changed', render)
  ];

  return () => {
    destroyAllCharts();
    unsubs.forEach((off) => off());
  };
}
