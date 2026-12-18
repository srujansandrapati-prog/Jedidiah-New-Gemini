import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, todayISO, formatDuration, escapeHTML } from './core/util.js';
import { toast, confirmDialog } from './core/ui.js';
import { platform } from './platform.js';
import { getQuestionRule, isResponseEmpty, scoreAttempt } from './marking.js';
import { renderRichHTML, hydrateRichContent } from './rich-content.js';
import { revokeExamDiagramUrls } from './diagrams.js';
import { setSlotStatus, addSlotStudySeconds } from './schedule.js';

const DRAFT_KEY = 'activeExamDraft';

let session = null;
let rootOverlay = null;
let tickHandle = null;
let keyHandler = null;

export async function getActiveExamDraft() {
  return db.getSetting(DRAFT_KEY, null);
}

export async function discardActiveExamDraft() {
  await db.setSetting(DRAFT_KEY, null);
  bus.emit('exam-draft:changed', null);
}

async function saveDraft() {
  if (!session) return;
  const struckObj = {};
  for (const [qId, set] of session.struck.entries()) {
    if (set.size) struckObj[qId] = [...set];
  }
  await db.setSetting(DRAFT_KEY, {
    examId: session.exam.id,
    examTitle: session.exam.title,
    mode: session.mode,
    slotId: session.slotId || null,
    questionIds: session.questions.map((q) => q.id),
    currentIndex: session.currentIndex,
    responses: session.responses,
    visited: [...session.visited],
    marked: [...session.marked],
    struck: struckObj,
    timeSpent: session.timeSpent,
    remainingSec: session.remainingSec,
    startedAt: session.startedAt,
    savedAt: Date.now()
  });
}

async function getExamBookmarkSet(examId) {
  const rows = await db.getByIndex('bookmarks', 'examId', examId);
  return new Set(rows.map((r) => r.questionId));
}

async function toggleBookmark(examId, questionId) {
  const id = `${examId}::${questionId}`;
  const existing = await db.get('bookmarks', id);
  if (existing && !existing.deleted) {
    await db.softDelete('bookmarks', id);
    return false;
  }
  await db.put('bookmarks', { id, examId, questionId, createdAt: Date.now() });
  return true;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export async function startExamSession({ examId, mode = 'full', slotId = null, resumeDraft = false } = {}) {
  const draft = resumeDraft ? await getActiveExamDraft() : null;
  const targetExamId = draft?.examId || examId;

  const exam = await db.get('exams', targetExamId);
  if (!exam) return toast('Exam not found', 'error');

  const allQuestions = (await db.getByIndex('questions', 'examId', exam.id))
    .sort((a, b) => (a.number || 0) - (b.number || 0));
  if (!allQuestions.length) return toast('This exam has no questions.', 'error');

  let selectedQuestions = allQuestions;

  if (draft && Array.isArray(draft.questionIds) && draft.questionIds.length) {
    const qMap = new Map(allQuestions.map((q) => [q.id, q]));
    selectedQuestions = draft.questionIds.map((id) => qMap.get(id)).filter(Boolean);
    mode = draft.mode || 'full';
    slotId = draft.slotId || slotId;
  } else if (mode === 'randomized') {
    const bySec = new Map();
    for (const q of allQuestions) {
      const s = q.section || 'General';
      if (!bySec.has(s)) bySec.set(s, []);
      bySec.get(s).push(q);
    }
    selectedQuestions = [];
    for (const list of bySec.values()) selectedQuestions.push(...shuffleArray(list));
  } else if (mode === 'incorrect') {
    const attempts = (await db.getByIndex('attempts', 'examId', exam.id))
      .sort((a, b) => (b.submittedAt || 0) - (a.submittedAt || 0));
    if (!attempts.length) return toast('Complete at least one attempt before using Incorrect-only retest.', 'info');
    const missSet = new Set(
      (attempts[0].perQuestion || []).filter((p) => p.status !== 'correct').map((p) => p.questionId)
    );
    selectedQuestions = allQuestions.filter((q) => missSet.has(q.id));
    if (!selectedQuestions.length) return toast('100% on the last attempt — no incorrect questions!', 'success');
  } else if (mode === 'bookmarked') {
    const bmSet = await getExamBookmarkSet(exam.id);
    selectedQuestions = allQuestions.filter((q) => bmSet.has(q.id));
    if (!selectedQuestions.length) return toast('No bookmarked questions in this exam yet.', 'info');
  }

  const bookmarks = await getExamBookmarkSet(exam.id);
  const ratio = selectedQuestions.length / allQuestions.length;
  const defaultSec = Math.max(60, Math.round((exam.durationMinutes || 60) * 60 * ratio));

  const struckMap = new Map();
  if (draft?.struck && typeof draft.struck === 'object') {
    for (const [k, arr] of Object.entries(draft.struck)) {
      if (Array.isArray(arr)) struckMap.set(k, new Set(arr));
    }
  }

  session = {
    exam,
    mode,
    slotId,
    questions: selectedQuestions,
    sections: [...new Set(selectedQuestions.map((q) => q.section || 'General'))],
    currentIndex: draft ? Math.min(draft.currentIndex || 0, selectedQuestions.length - 1) : 0,
    responses: draft?.responses ? { ...draft.responses } : {},
    visited: new Set(draft?.visited || [selectedQuestions[0].id]),
    marked: new Set(draft?.marked || []),
    struck: struckMap,
    bookmarks,
    timeSpent: draft?.timeSpent ? { ...draft.timeSpent } : {},
    remainingSec: Number.isFinite(draft?.remainingSec) ? draft.remainingSec : defaultSec,
    startedAt: draft?.startedAt || Date.now(),
    paletteOpen: false
  };

  mountExamShell();
  await saveDraft();
  startClock();
  bindKeyboard();
  platform.wakeLock.acquire();
  renderCurrentQuestion();
}

function getPaletteStatus(q) {
  const answered = !isResponseEmpty(q.type, session.responses[q.id]);
  const marked = session.marked.has(q.id);
  const visited = session.visited.has(q.id);
  if (answered && marked) return 'ans-marked';
  if (marked) return 'marked';
  if (answered) return 'answered';
  if (visited) return 'not-answered';
  return 'not-visited';
}

function mountExamShell() {
  unmountExamShell();
  rootOverlay = document.createElement('div');
  rootOverlay.className = 'cbt-overlay';
  rootOverlay.innerHTML = `
    <header class="cbt-topbar">
      <div class="cbt-top-left">
        <strong class="cbt-exam-title">${escapeHTML(session.exam.title)}</strong>
        <span class="badge badge-blue">${escapeHTML(session.mode.toUpperCase())}</span>
      </div>
      <div class="cbt-sections" id="cbt-sections"></div>
      <div class="cbt-top-right">
        <div class="cbt-timer" id="cbt-timer">${formatDuration(session.remainingSec)}</div>
        <button type="button" class="btn btn-ghost btn-sm" id="cbt-fs-btn" title="Fullscreen">⤢</button>
        <button type="button" class="btn btn-ghost btn-sm cbt-mobile-pal-btn" id="cbt-pal-toggle">Palette</button>
        <button type="button" class="btn btn-danger btn-sm" id="cbt-submit-btn">Submit</button>
      </div>
    </header>
    <div class="cbt-body">
      <section class="cbt-main" id="cbt-main"></section>
      <aside class="cbt-palette-pane" id="cbt-palette-pane"></aside>
    </div>
  `;

  document.body.appendChild(rootOverlay);

  rootOverlay.querySelector('#cbt-fs-btn').onclick = () => {
    if (!document.fullscreenElement) rootOverlay.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.().catch(() => {});
  };

  rootOverlay.querySelector('#cbt-pal-toggle').onclick = () => {
    session.paletteOpen = !session.paletteOpen;
    rootOverlay.querySelector('#cbt-palette-pane').classList.toggle('open', session.paletteOpen);
  };

  rootOverlay.querySelector('#cbt-submit-btn').onclick = async () => {
    const answered = session.questions.filter((q) => !isResponseEmpty(q.type, session.responses[q.id])).length;
    const unans = session.questions.length - answered;
    const ok = await confirmDialog(
      'Submit Mock Exam?',
      `Answered: ${answered} · Unanswered: ${unans} · Time left: ${formatDuration(session.remainingSec)}. Submit now?`
    );
    if (ok) await submitSession(false);
  };

  renderSectionTabs();
}

function renderSectionTabs() {
  const el = rootOverlay?.querySelector('#cbt-sections');
  if (!el || !session) return;
  const activeSec = session.questions[session.currentIndex]?.section || 'General';

  el.innerHTML = session.sections
    .map((sec) => `<button type="button" class="cbt-sec-tab ${sec === activeSec ? 'active' : ''}" data-sec="${escapeHTML(sec)}">${escapeHTML(sec)}</button>`)
    .join('');

  el.querySelectorAll('[data-sec]').forEach((btn) => {
    btn.onclick = () => {
      const idx = session.questions.findIndex((q) => (q.section || 'General') === btn.dataset.sec);
      if (idx >= 0) goToQuestion(idx);
    };
  });
}

function goToQuestion(idx) {
  if (!session) return;
  const bounded = Math.max(0, Math.min(session.questions.length - 1, idx));
  session.currentIndex = bounded;
  session.visited.add(session.questions[bounded].id);
  saveDraft();
  renderSectionTabs();
  renderCurrentQuestion();
}

async function renderCurrentQuestion() {
  if (!session || !rootOverlay) return;
  const q = session.questions[session.currentIndex];
  session.visited.add(q.id);
  const rule = getQuestionRule(q, session.exam);
  const resp = session.responses[q.id];
  const isBm = session.bookmarks.has(q.id);
  const isMarked = session.marked.has(q.id);

  const mainEl = rootOverlay.querySelector('#cbt-main');
  mainEl.innerHTML = `
    <div class="cbt-q-header">
      <div class="cbt-q-head-left">
        <span class="cbt-q-num">Question ${session.currentIndex + 1} of ${session.questions.length}</span>
        <span class="badge badge-blue">${escapeHTML(q.type)}</span>
        <span class="badge badge-green">+${rule.positive}</span>
        <span class="badge ${rule.negative > 0 ? 'badge-red' : 'badge-warn'}">${rule.negative > 0 ? `-${Math.round(rule.negative * 100) / 100}` : 'No Negative'}</span>
        ${q.topic ? `<span class="muted-small">${escapeHTML(q.topic)}</span>` : ''}
      </div>
      <div class="cbt-q-head-right">
        <span class="cbt-q-time" id="cbt-q-time">⏱ ${formatDuration(session.timeSpent[q.id] || 0)}</span>
        <button type="button" class="btn btn-ghost btn-sm" id="cbt-bm-btn">${isBm ? '★ Bookmarked' : '☆ Bookmark'}</button>
      </div>
    </div>

    <div class="cbt-q-scroll">
      ${q.passage ? `<div class="cbt-passage-card"><div class="cbt-passage-label">Common Data / Passage</div>${renderRichHTML(q.passage)}</div>` : ''}
      <div class="cbt-stem">${renderRichHTML(q.text)}</div>
      <div class="cbt-response-area" id="cbt-response-area">${renderInputArea(q, resp)}</div>
    </div>

    <div class="cbt-q-footer">
      <div class="cbt-footer-left">
        <button type="button" class="btn btn-ghost btn-sm" id="cbt-prev-btn" ${session.currentIndex === 0 ? 'disabled' : ''}>← Previous</button>
        <button type="button" class="btn btn-ghost btn-sm" id="cbt-clear-btn">Clear Response</button>
        <button type="button" class="btn btn-secondary btn-sm" id="cbt-mark-btn">${isMarked ? 'Unmark Review' : 'Mark for Review & Next'}</button>
      </div>
      <div class="cbt-footer-right">
        <button type="button" class="btn btn-primary btn-sm" id="cbt-next-btn">
          ${session.currentIndex === session.questions.length - 1 ? 'Save' : 'Save & Next →'}
        </button>
      </div>
    </div>
  `;

  bindResponseInputs(mainEl, q);

  mainEl.querySelector('#cbt-bm-btn').onclick = async () => {
    const nowBm = await toggleBookmark(session.exam.id, q.id);
    if (nowBm) session.bookmarks.add(q.id);
    else session.bookmarks.delete(q.id);
    renderCurrentQuestion();
  };

  mainEl.querySelector('#cbt-prev-btn').onclick = () => goToQuestion(session.currentIndex - 1);
  mainEl.querySelector('#cbt-next-btn').onclick = () => {
    saveDraft();
    if (session.currentIndex < session.questions.length - 1) goToQuestion(session.currentIndex + 1);
    else toast('Response saved — click Submit when ready.', 'info');
  };

  mainEl.querySelector('#cbt-clear-btn').onclick = () => {
    delete session.responses[q.id];
    saveDraft();
    renderCurrentQuestion();
  };

  mainEl.querySelector('#cbt-mark-btn').onclick = () => {
    if (session.marked.has(q.id)) {
      session.marked.delete(q.id);
      renderCurrentQuestion();
    } else {
      session.marked.add(q.id);
      if (session.currentIndex < session.questions.length - 1) goToQuestion(session.currentIndex + 1);
      else renderCurrentQuestion();
    }
    saveDraft();
  };

  renderPalette();
  await hydrateRichContent(mainEl, session.exam.id);
}

function renderInputArea(q, resp) {
  if (q.type === 'NAT') {
    return `
      <div class="cbt-nat-box">
        <label class="field-label" for="cbt-nat-input">Numerical Answer (digits, decimal point, or minus sign)</label>
        <input id="cbt-nat-input" class="input cbt-nat-input" type="text" inputmode="decimal" placeholder="Enter numerical value..." value="${escapeHTML(resp ?? '')}" autocomplete="off" />
      </div>
    `;
  }

  const selectedSet = new Set(q.type === 'MSQ' ? (Array.isArray(resp) ? resp : []) : resp ? [resp] : []);
  const struckSet = session.struck.get(q.id) || new Set();

  return `
    <div class="cbt-options-list">
      ${(q.options || [])
        .map((opt) => {
          const checked = selectedSet.has(opt.key);
          const isStruck = struckSet.has(opt.key);
          const strikeStyle = isStruck ? 'style="text-decoration:line-through; opacity:0.48;"' : '';
          return `
            <label class="cbt-option ${checked ? 'selected' : ''}" data-opt-key="${escapeHTML(opt.key)}" ${strikeStyle} title="Right-click to strike out / restore option">
              <input type="${q.type === 'MSQ' ? 'checkbox' : 'radio'}" name="cbt-opt" value="${escapeHTML(opt.key)}" ${checked ? 'checked' : ''} />
              <span class="cbt-opt-badge">${escapeHTML(opt.key)}</span>
              <span class="cbt-opt-text">${renderRichHTML(opt.text)}</span>
            </label>
          `;
        })
        .join('')}
    </div>
  `;
}

function bindResponseInputs(mainEl, q) {
  if (q.type === 'NAT') {
    const inp = mainEl.querySelector('#cbt-nat-input');
    inp?.addEventListener('input', () => {
      const cleaned = inp.value.replace(/[^0-9.\-]/g, '');
      if (cleaned !== inp.value) inp.value = cleaned;
      if (cleaned === '') delete session.responses[q.id];
      else session.responses[q.id] = cleaned;
      renderPalette();
      saveDraft();
    });
    return;
  }

  mainEl.querySelectorAll('.cbt-option').forEach((lbl) => {
    const optKey = lbl.dataset.optKey;
    const inp = lbl.querySelector('input');

    lbl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!session.struck.has(q.id)) session.struck.set(q.id, new Set());
      const set = session.struck.get(q.id);
      if (set.has(optKey)) {
        set.delete(optKey);
        lbl.style.textDecoration = '';
        lbl.style.opacity = '';
      } else {
        set.add(optKey);
        lbl.style.textDecoration = 'line-through';
        lbl.style.opacity = '0.48';
      }
      saveDraft();
    });

    inp.addEventListener('change', () => {
      if (q.type === 'MCQ') {
        session.responses[q.id] = inp.value;
      } else {
        const current = new Set(Array.isArray(session.responses[q.id]) ? session.responses[q.id] : []);
        if (inp.checked) current.add(inp.value);
        else current.delete(inp.value);
        if (current.size) session.responses[q.id] = [...current].sort();
        else delete session.responses[q.id];
      }
      mainEl.querySelectorAll('.cbt-option').forEach((node) => {
        node.classList.toggle('selected', node.querySelector('input').checked);
      });
      renderPalette();
      saveDraft();
    });
  });
}

function renderPalette() {
  const pane = rootOverlay?.querySelector('#cbt-palette-pane');
  if (!pane || !session) return;

  const counts = { answered: 0, 'not-answered': 0, marked: 0, 'ans-marked': 0, 'not-visited': 0 };
  const buttonsHTML = session.questions
    .map((q, idx) => {
      const st = getPaletteStatus(q);
      counts[st]++;
      return `<button type="button" class="pal-btn pal-${st} ${idx === session.currentIndex ? 'current' : ''}" data-pal-idx="${idx}">${idx + 1}</button>`;
    })
    .join('');

  pane.innerHTML = `
    <div class="pal-header">
      <strong>Question Palette</strong>
      <button type="button" class="icon-btn cbt-mobile-pal-btn" id="pal-close-btn">✕</button>
    </div>
    <div class="pal-legend">
      <span><i class="pal-dot pal-answered"></i> Answered (${counts.answered})</span>
      <span><i class="pal-dot pal-not-answered"></i> Not Answered (${counts['not-answered']})</span>
      <span><i class="pal-dot pal-marked"></i> Marked (${counts.marked})</span>
      <span><i class="pal-dot pal-ans-marked"></i> Ans + Marked (${counts['ans-marked']})</span>
      <span><i class="pal-dot pal-not-visited"></i> Not Visited (${counts['not-visited']})</span>
    </div>
    <div class="pal-grid">${buttonsHTML}</div>
    <div class="pal-shortcuts muted-small">
      Keys: ←/→ Nav · 1–4 Option · M Mark · C Clear · B Bookmark · Right-click: Strike option
    </div>
  `;

  pane.querySelector('#pal-close-btn')?.addEventListener('click', () => {
    session.paletteOpen = false;
    pane.classList.remove('open');
  });

  pane.querySelectorAll('[data-pal-idx]').forEach((btn) => {
    btn.onclick = () => {
      session.paletteOpen = false;
      pane.classList.remove('open');
      goToQuestion(Number(btn.dataset.palIdx));
    };
  });
}

function startClock() {
  stopClock();
  let saveCounter = 0;

  tickHandle = setInterval(() => {
    if (!session) return;
    session.remainingSec = Math.max(0, session.remainingSec - 1);
    const activeQ = session.questions[session.currentIndex];
    if (activeQ) {
      session.timeSpent[activeQ.id] = (session.timeSpent[activeQ.id] || 0) + 1;
      const qTimeEl = rootOverlay?.querySelector('#cbt-q-time');
      if (qTimeEl) qTimeEl.textContent = `⏱ ${formatDuration(session.timeSpent[activeQ.id])}`;
    }

    const timerEl = rootOverlay?.querySelector('#cbt-timer');
    if (timerEl) {
      timerEl.textContent = formatDuration(session.remainingSec);
      timerEl.classList.toggle('urgent', session.remainingSec <= 300);
    }

    saveCounter++;
    if (saveCounter >= 5) { saveCounter = 0; saveDraft(); }
    if (session.remainingSec <= 0) submitSession(true);
  }, 1000);
}

function stopClock() {
  if (tickHandle) { clearInterval(tickHandle); tickHandle = null; }
}

function bindKeyboard() {
  unbindKeyboard();
  keyHandler = (e) => {
    if (!session) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;

    const q = session.questions[session.currentIndex];
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (session.currentIndex < session.questions.length - 1) goToQuestion(session.currentIndex + 1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (session.currentIndex > 0) goToQuestion(session.currentIndex - 1);
    } else if (e.key.toLowerCase() === 'm') {
      rootOverlay?.querySelector('#cbt-mark-btn')?.click();
    } else if (e.key.toLowerCase() === 'c') {
      rootOverlay?.querySelector('#cbt-clear-btn')?.click();
    } else if (e.key.toLowerCase() === 'b') {
      rootOverlay?.querySelector('#cbt-bm-btn')?.click();
    } else if (['1', '2', '3', '4'].includes(e.key) && q && q.type !== 'NAT') {
      const opt = q.options?.[Number(e.key) - 1];
      if (opt) {
        const input = rootOverlay?.querySelector(`.cbt-option[data-opt-key="${opt.key}"] input`);
        if (input) {
          input.checked = q.type === 'MSQ' ? !input.checked : true;
          input.dispatchEvent(new Event('change'));
        }
      }
    }
  };
  window.addEventListener('keydown', keyHandler);
}

function unbindKeyboard() {
  if (keyHandler) { window.removeEventListener('keydown', keyHandler); keyHandler = null; }
}

function unmountExamShell() {
  stopClock();
  unbindKeyboard();
  platform.wakeLock.release();
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  if (rootOverlay) { rootOverlay.remove(); rootOverlay = null; }
}

async function autoCaptureMistakes(exam, questions, scored) {
  const existingMistakes = await db.getAll('mistakes');
  const byQuestionId = new Map(existingMistakes.filter((m) => m.questionId).map((m) => [m.questionId, m]));
  const qById = new Map(questions.map((q) => [q.id, q]));
  const nextDue = Date.now() + 86400000;

  const toPut = [];
  for (const pq of scored.perQuestion) {
    if (pq.status !== 'incorrect') continue;
    const q = qById.get(pq.questionId);
    if (!q) continue;

    const prev = byQuestionId.get(q.id);
    if (prev) {
      toPut.push({ ...prev, wrongCount: (prev.wrongCount || 1) + 1, lastWrongAt: Date.now(), nextDue, updatedAt: Date.now() });
    } else {
      toPut.push({
        id: uid('mist'),
        examId: exam.id,
        examTitle: exam.title,
        questionId: q.id,
        topic: q.topic || q.section || 'General',
        prompt: q.text,
        answer: Array.isArray(q.answer) ? q.answer.join(', ') : String(q.answer),
        note: '',
        tags: [exam.track || 'Mock', q.section || 'Core'],
        wrongCount: 1,
        reviewStep: 0,
        lastWrongAt: Date.now(),
        nextDue,
        createdAt: Date.now()
      });
    }
  }

  if (toPut.length) {
    await db.putMany('mistakes', toPut);
    bus.emit('mistakes:changed', { addedOrUpdated: toPut.length });
    bus.emit('alarms:resync-needed', { reason: 'mistakes-captured' });
  }
}

async function submitSession(autoSubmitted = false) {
  if (!session) return;
  const { exam, mode, slotId, questions, responses, timeSpent, startedAt } = session;

  const scored = scoreAttempt(exam, questions, responses, timeSpent);
  const attempt = {
    id: uid('att'),
    examId: exam.id,
    examTitle: exam.title,
    track: exam.track || '',
    mode,
    slotId: slotId || null,
    startedAt,
    submittedAt: Date.now(),
    autoSubmitted,
    ...scored
  };

  await db.put('attempts', attempt);
  await autoCaptureMistakes(exam, questions, scored);

  const date = todayISO();
  if (scored.totalTimeSec >= 10) {
    await db.put('sessions', {
      id: uid('sess'),
      date,
      title: `Mock: ${exam.title}`,
      mode: 'exam',
      slotId: slotId || null,
      examId: exam.id,
      startedAt,
      endedAt: Date.now(),
      durationSec: scored.totalTimeSec
    });
    if (slotId) {
      await addSlotStudySeconds(slotId, scored.totalTimeSec, date);
      await setSlotStatus(slotId, 'done', { dateISO: date, attemptId: attempt.id });
    }
    bus.emit('sessions:changed', { examId: exam.id });
  }

  await discardActiveExamDraft();
  unmountExamShell();
  session = null;

  bus.emit('attempts:changed', { attemptId: attempt.id, examId: exam.id });
  toast(autoSubmitted ? 'Time up — exam auto-submitted!' : `Submitted! Score: ${attempt.totalScore} / ${attempt.maxScore}`, 'success', 4500);
  await openAttemptReview(attempt.id);
}

export async function openAttemptReview(attemptId) {
  const attempt = await db.get('attempts', attemptId);
  if (!attempt) return toast('Attempt record not found', 'error');

  const [exam, questions, bookmarks, mistakes] = await Promise.all([
    db.get('exams', attempt.examId),
    db.getByIndex('questions', 'examId', attempt.examId),
    getExamBookmarkSet(attempt.examId),
    db.getAll('mistakes')
  ]);

  const qById = new Map(questions.map((q) => [q.id, q]));
  const mistakeByQ = new Map(mistakes.filter((m) => m.questionId).map((m) => [m.questionId, m]));

  let filter = 'all';
  const overlay = document.createElement('div');
  overlay.className = 'cbt-overlay review-overlay';

  async function render() {
    const items = (attempt.perQuestion || []).filter((pq) => {
      if (filter === 'all') return true;
      if (filter === 'bookmarked') return bookmarks.has(pq.questionId);
      return pq.status === filter;
    });

    overlay.innerHTML = `
      <header class="cbt-topbar">
        <div class="cbt-top-left">
          <strong class="cbt-exam-title">Review: ${escapeHTML(attempt.examTitle)}</strong>
          <span class="badge badge-blue">${escapeHTML((attempt.mode || 'full').toUpperCase())}</span>
        </div>
        <div class="cbt-top-right">
          <button type="button" class="btn btn-secondary btn-sm" id="rev-retest-wrong">Retest Incorrect</button>
          <button type="button" class="btn btn-primary btn-sm" id="rev-close-btn">Done</button>
        </div>
      </header>

      <div class="review-container">
        <section class="card">
          <div class="kpi-strip">
            <div class="kpi-box">
              <span class="kpi-label">Total Score</span>
              <strong class="kpi-val">${attempt.totalScore} / ${attempt.maxScore}</strong>
              <span class="kpi-sub">${attempt.percentage}% net</span>
            </div>
            <div class="kpi-box">
              <span class="kpi-label">Accuracy</span>
              <strong class="kpi-val">${attempt.accuracy}%</strong>
              <span class="kpi-sub">${attempt.correctCount} right · ${attempt.incorrectCount} wrong · ${attempt.unattemptedCount} skipped</span>
            </div>
            <div class="kpi-box">
              <span class="kpi-label">Time Spent</span>
              <strong class="kpi-val">${formatDuration(attempt.totalTimeSec)}</strong>
              <span class="kpi-sub">${new Date(attempt.submittedAt).toLocaleString()}</span>
            </div>
          </div>

          <div class="rc-table-wrap" style="margin-top:14px">
            <table class="rc-table">
              <thead><tr><th>Section</th><th>Attempted</th><th>Correct</th><th>Wrong</th><th>Accuracy</th><th>Score</th><th>Time</th></tr></thead>
              <tbody>
                ${(attempt.sectionStats || [])
                  .map((s) => `
                    <tr>
                      <td><strong>${escapeHTML(s.section)}</strong></td>
                      <td>${s.attempted} / ${s.total}</td>
                      <td>${s.correct}</td>
                      <td>${s.incorrect}</td>
                      <td>${s.accuracy}%</td>
                      <td><strong>${s.score} / ${s.maxScore}</strong></td>
                      <td>${formatDuration(s.timeSec)}</td>
                    </tr>
                  `)
                  .join('')}
              </tbody>
            </table>
          </div>
        </section>

        <div class="review-filter-bar">
          ${[
            ['all', `All (${attempt.totalQuestions})`],
            ['correct', `Correct (${attempt.correctCount})`],
            ['incorrect', `Incorrect (${attempt.incorrectCount})`],
            ['unattempted', `Skipped (${attempt.unattemptedCount})`],
            ['bookmarked', 'Bookmarked']
          ].map(([k, lbl]) => `<button type="button" class="day-filter-btn ${filter === k ? 'active' : ''}" data-rev-filter="${k}">${lbl}</button>`).join('')}
        </div>

        <div class="review-list">
          ${items
            .map((pq, i) => {
              const q = qById.get(pq.questionId);
              if (!q) return '';
              const statusCls = pq.status === 'correct' ? 'badge-green' : pq.status === 'incorrect' ? 'badge-red' : 'badge-warn';
              const userRespText = pq.response === null || pq.response === undefined
                ? 'Unattempted'
                : Array.isArray(pq.response) ? pq.response.join(', ') : String(pq.response);
              const ansText = Array.isArray(q.answer) ? q.answer.join(', ') : String(q.answer);
              const mist = mistakeByQ.get(q.id);

              return `
                <article class="card review-q-card status-${pq.status}">
                  <div class="cbt-q-header" style="padding:0 0 10px; border-bottom:1px solid var(--border-subtle)">
                    <div class="cbt-q-head-left">
                      <strong>Q${q.number || i + 1}</strong>
                      <span class="badge ${statusCls}">${pq.status.toUpperCase()} (${pq.marksAwarded >= 0 ? '+' : ''}${pq.marksAwarded})</span>
                      <span class="badge badge-blue">${escapeHTML(q.type)}</span>
                      <span class="muted-small">${escapeHTML(q.topic || q.section)} · ⏱ ${formatDuration(pq.timeSec)}</span>
                    </div>
                    <button type="button" class="btn btn-ghost btn-sm" data-rev-bm="${escapeHTML(q.id)}">${bookmarks.has(q.id) ? '★ Bookmarked' : '☆ Bookmark'}</button>
                  </div>

                  ${q.passage ? `<div class="cbt-passage-card" style="margin-top:10px">${renderRichHTML(q.passage)}</div>` : ''}
                  <div class="cbt-stem" style="margin-top:10px">${renderRichHTML(q.text)}</div>

                  ${q.options?.length ? `
                    <div class="review-options">
                      ${q.options.map((opt) => {
                        const expectedSet = new Set(Array.isArray(q.answer) ? q.answer : [String(q.answer)]);
                        const userSet = new Set(Array.isArray(pq.response) ? pq.response : pq.response ? [String(pq.response)] : []);
                        const cls = expectedSet.has(opt.key) ? 'rev-opt-correct' : userSet.has(opt.key) ? 'rev-opt-wrong' : '';
                        return `<div class="rev-opt ${cls}"><strong>${escapeHTML(opt.key)}.</strong> <span>${renderRichHTML(opt.text)}</span></div>`;
                      }).join('')}
                    </div>
                  ` : ''}

                  <div class="review-ans-strip">
                    <span>Your Answer: <strong>${escapeHTML(userRespText)}</strong></span>
                    <span>Correct Answer: <strong>${escapeHTML(ansText)}</strong></span>
                  </div>

                  ${q.explanation ? `<div class="review-solution"><strong>Solution:</strong>${renderRichHTML(q.explanation)}</div>` : ''}

                  ${mist ? `
                    <div class="review-mistake-box">
                      <label class="field-label">Mistake Log Note (feeds Strict Alarms &amp; Revision)</label>
                      <div class="review-mistake-row">
                        <input type="text" class="input" data-mist-input="${escapeHTML(mist.id)}" placeholder="Why did you miss this?" value="${escapeHTML(mist.note || '')}" />
                        <button type="button" class="btn btn-secondary btn-sm" data-mist-save="${escapeHTML(mist.id)}">Save Note</button>
                      </div>
                    </div>
                  ` : ''}
                </article>
              `;
            })
            .join('')}
        </div>
      </div>
    `;

    overlay.querySelector('#rev-close-btn').onclick = () => {
      revokeExamDiagramUrls(attempt.examId);
      overlay.remove();
    };
    overlay.querySelector('#rev-retest-wrong').onclick = () => {
      overlay.remove();
      startExamSession({ examId: attempt.examId, mode: 'incorrect' });
    };
    overlay.querySelectorAll('[data-rev-filter]').forEach((btn) => {
      btn.onclick = () => { filter = btn.dataset.revFilter; render(); };
    });
    overlay.querySelectorAll('[data-rev-bm]').forEach((btn) => {
      btn.onclick = async () => {
        const qId = btn.dataset.revBm;
        const on = await toggleBookmark(attempt.examId, qId);
        if (on) bookmarks.add(qId); else bookmarks.delete(qId);
        render();
      };
    });
    overlay.querySelectorAll('[data-mist-save]').forEach((btn) => {
      btn.onclick = async () => {
        const mId = btn.dataset.mistSave;
        const inp = overlay.querySelector(`[data-mist-input="${mId}"]`);
        const rec = await db.get('mistakes', mId);
        if (rec) {
          rec.note = inp?.value.trim() || '';
          await db.put('mistakes', rec);
          mistakeByQ.set(rec.questionId, rec);
          bus.emit('mistakes:changed', { id: mId });
          toast('Mistake note saved', 'success');
        }
      };
    });

    await hydrateRichContent(overlay, exam?.id || attempt.examId);
  }

  document.body.appendChild(overlay);
  await render();
}
