import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, escapeHTML } from './core/util.js';
import { openModal, toast } from './core/ui.js';
import { DEFAULT_MARKING_RULES } from './marking.js';
import { importDiagramsFromZip, importDiagramImages, autoCropFromPdf } from './diagrams.js';

export function buildQuestionsPrompt(examTitle = 'GATE EE Mock Test', track = 'GATE EE') {
  return [
    'Convert the exam paper into STRICT JSON only (no markdown explanation outside JSON).',
    `Target Exam: "${examTitle}" | Track: "${track}".`,
    'Rules:',
    '1. Support types: "MCQ" (single option key A/B/C/D), "MSQ" (array of keys e.g. ["A","C"]), "NAT" (number or "min:max" range).',
    '2. Use standard LaTeX ($...$ inline, $$...$$ block) for equations and Markdown tables where needed.',
    '3. Whenever a question references a figure/circuit/graph, insert [IMG:fig_key] in the text (e.g. [IMG:Q4_circuit]) instead of describing it away.',
    '4. Group related passage questions by repeating the same "passage" string on those questions.',
    '',
    'Required JSON Schema:',
    JSON.stringify(
      {
        title: examTitle,
        track,
        subject: 'Full Syllabus',
        durationMinutes: 180,
        markingScheme: [
          { section: 'General Aptitude', type: 'MCQ', marks: 1, positive: 1, negative: 0.3333 },
          { section: 'General Aptitude', type: 'MCQ', marks: 2, positive: 2, negative: 0.6667 },
          { section: 'Core EE', type: 'MCQ', marks: 1, positive: 1, negative: 0.3333 },
          { section: 'Core EE', type: 'MCQ', marks: 2, positive: 2, negative: 0.6667 },
          { section: 'Core EE', type: 'MSQ', marks: 2, positive: 2, negative: 0 },
          { section: 'Core EE', type: 'NAT', marks: 2, positive: 2, negative: 0 }
        ],
        questions: [
          {
            number: 1,
            section: 'Core EE',
            topic: 'Network Theory',
            type: 'MCQ',
            marks: 1,
            passage: '',
            text: 'Find the Thevenin resistance across terminals A-B in [IMG:Q1_ckt].',
            options: ['2 Ω', '4 Ω', '6 Ω', '8 Ω'],
            answer: 'B',
            tolerance: 0.01,
            explanation: 'Short independent voltage sources and open current sources to get $R_{th} = 4\\,\\Omega$.'
          }
        ]
      },
      null,
      2
    )
  ].join('\n');
}

export function buildCoordinatesPrompt() {
  return [
    'Locate every diagram/figure/circuit in the attached exam PDF and output STRICT JSON only.',
    'Use the exact same diagram keys used in [IMG:key] tokens from Prompt 1.',
    'Coordinates must use box_2d: [ymin, xmin, ymax, xmax] on a 0–1000 normalized page scale (1-based page number).',
    '',
    'Required JSON Schema:',
    JSON.stringify(
      [
        { key: 'Q1_ckt', page: 1, box_2d: [180, 120, 410, 620] },
        { key: 'Q5_bode', page: 3, box_2d: [500, 100, 780, 880] }
      ],
      null,
      2
    )
  ].join('\n');
}

function stripJsonFences(raw = '') {
  const s = String(raw || '').trim();
  const match = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return match ? match[1].trim() : s;
}

export function validateExamJSON(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(stripJsonFences(rawText));
  } catch (err) {
    return { valid: false, errors: [`Invalid JSON syntax: ${err.message}`] };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, errors: ['Root JSON must be an object.'] };
  }

  const rawQuestions = Array.isArray(parsed.questions) ? parsed.questions : [];
  if (!rawQuestions.length) {
    return { valid: false, errors: ['"questions" must be a non-empty array.'] };
  }

  const errors = [];
  const examId = uid('exam');

  const markingScheme = Array.isArray(parsed.markingScheme) && parsed.markingScheme.length
    ? parsed.markingScheme.map((r) => ({
        section: String(r.section || '*').trim(),
        type: String(r.type || 'MCQ').toUpperCase(),
        marks: Number(r.marks || r.positive || 1),
        positive: Number(r.positive ?? r.marks ?? 1),
        negative: Math.abs(Number(r.negative ?? 0))
      }))
    : DEFAULT_MARKING_RULES;

  const questions = rawQuestions.map((q, idx) => {
    const qNum = Number(q.number || idx + 1);
    const type = String(q.type || 'MCQ').toUpperCase();
    if (!['MCQ', 'MSQ', 'NAT'].includes(type)) {
      errors.push(`Q${qNum}: unsupported type "${type}" (use MCQ, MSQ, or NAT).`);
    }

    const text = String(q.text || q.question || '').trim();
    if (!text) errors.push(`Q${qNum}: question text is empty.`);

    let options = [];
    if (type === 'MCQ' || type === 'MSQ') {
      if (!Array.isArray(q.options) || q.options.length < 2) {
        errors.push(`Q${qNum}: ${type} requires at least 2 options.`);
      } else {
        options = q.options.map((o, i) => {
          if (typeof o === 'string') return { key: String.fromCharCode(65 + i), text: o };
          return { key: String(o.key || String.fromCharCode(65 + i)).toUpperCase(), text: String(o.text || '') };
        });
      }
    }

    if (q.answer === undefined || q.answer === null || q.answer === '') {
      errors.push(`Q${qNum}: missing "answer".`);
    }

    return {
      id: uid('q'),
      examId,
      number: qNum,
      section: String(q.section || 'General').trim(),
      topic: String(q.topic || q.section || 'General').trim(),
      type,
      marks: Number(q.marks || 1),
      positive: Number.isFinite(Number(q.positive)) ? Number(q.positive) : undefined,
      negative: Number.isFinite(Number(q.negative)) ? Number(q.negative) : undefined,
      passage: String(q.passage || '').trim(),
      text,
      options,
      answer: q.answer,
      tolerance: Number.isFinite(Number(q.tolerance)) ? Number(q.tolerance) : 0.01,
      explanation: String(q.explanation || '').trim()
    };
  });

  const sections = [...new Set(questions.map((q) => q.section))];
  const exam = {
    id: examId,
    title: String(parsed.title || 'Untitled Mock Exam').trim(),
    track: String(parsed.track || 'GATE EE').trim(),
    subject: String(parsed.subject || 'Full Syllabus').trim(),
    durationMinutes: Math.max(1, Number(parsed.durationMinutes || 60)),
    sections,
    markingScheme,
    questionCount: questions.length,
    createdAt: Date.now()
  };

  return { valid: errors.length === 0, errors, exam, questions };
}

export async function saveImportedExam(exam, questions) {
  await db.put('exams', exam);
  await db.putMany('questions', questions);
  bus.emit('exams:changed', { examId: exam.id });
  return exam;
}

export async function importSampleGateEETest() {
  const samplePayload = {
    title: 'GATE EE Sample Mini-Mock (Built-In)',
    track: 'GATE EE',
    subject: 'Mixed Core + GA',
    durationMinutes: 25,
    markingScheme: [
      { section: 'General Aptitude', type: 'MCQ', marks: 1, positive: 1, negative: 1 / 3 },
      { section: 'Core EE', type: 'MCQ', marks: 1, positive: 1, negative: 1 / 3 },
      { section: 'Core EE', type: 'MCQ', marks: 2, positive: 2, negative: 2 / 3 },
      { section: 'Core EE', type: 'MSQ', marks: 2, positive: 2, negative: 0 },
      { section: 'Core EE', type: 'NAT', marks: 2, positive: 2, negative: 0 }
    ],
    questions: [
      {
        number: 1,
        section: 'General Aptitude',
        topic: 'Quantitative Aptitude',
        type: 'MCQ',
        marks: 1,
        text: 'A student solves 60% of a test in the first hour and 50% of the remaining questions in the next 30 minutes. What percentage of the total test remains unsolved?',
        options: ['10%', '15%', '20%', '25%'],
        answer: 'C',
        explanation: 'Remaining after hour 1 = $40\\%$. Half of $40\\%$ is $20\\%$, leaving $20\\%$ unsolved.'
      },
      {
        number: 2,
        section: 'Core EE',
        topic: 'Network Theory',
        type: 'NAT',
        marks: 2,
        text: 'A series $RLC$ circuit has $R = 10\\,\\Omega$, $L = 0.1\\,\\text{H}$, and $C = 100\\,\\mu\\text{F}$. Find the resonant frequency $\\omega_0$ in $\\text{rad/s}$ (rounded to 1 decimal place).',
        answer: '316.2:316.3',
        tolerance: 0.1,
        explanation: '$$\\omega_0 = \\frac{1}{\\sqrt{LC}} = \\frac{1}{\\sqrt{0.1 \\times 100 \\times 10^{-6}}} \\approx 316.23\\,\\text{rad/s}$$'
      },
      {
        number: 3,
        section: 'Core EE',
        topic: 'Signals and Systems',
        type: 'MCQ',
        marks: 1,
        text: 'For a continuous-time LTI system with impulse response $h(t) = e^{-2t}u(t)$, the system is:',
        options: ['Causal and BIBO stable', 'Causal and unstable', 'Non-causal and stable', 'Non-causal and unstable'],
        answer: 'A',
        explanation: '$h(t) = 0$ for $t < 0$ (causal), and $\\int_0^\\infty |e^{-2t}|\\,dt = \\frac{1}{2} < \\infty$ (BIBO stable).'
      },
      {
        number: 4,
        section: 'Core EE',
        topic: 'Control Systems',
        type: 'MSQ',
        marks: 2,
        text: 'Consider a unity negative feedback system with open-loop transfer function $G(s) = \\frac{K}{s(s+2)(s+4)}$. Which of the following statements are **TRUE**?',
        options: [
          'The system is Type-1 with zero steady-state error to a unit step input.',
          'The centroid of asymptotes on the real axis lies at $-2$.',
          'The number of root locus branches is 2.',
          'The marginal stability gain from Routh-Hurwitz is $K = 48$.'
        ],
        answer: ['A', 'B', 'D'],
        explanation: 'One pole at origin gives Type-1 (A true). Centroid $\\sigma_a = \\frac{0-2-4}{3} = -2$ (B true). $s^3+6s^2+8s+K=0 \\Rightarrow K_{mar}=48$ (D true). Branches = 3.'
      },
      {
        number: 5,
        section: 'Core EE',
        topic: 'Power Systems',
        type: 'MCQ',
        marks: 2,
        passage: 'A lossless 3-phase transmission line has the following per-phase parameters:\n\n| Parameter | Value |\n|---|---|\n| Inductance $L$ | $1.0\\,\\text{mH/km}$ |\n| Capacitance $C$ | $0.01\\,\\mu\\text{F/km}$ |\n| Receiving-end voltage $V_R$ | $400\\,\\text{kV}$ (line-to-line) |',
        text: 'Using the table above, what is the Surge Impedance $Z_c$ of the line?',
        options: ['$250\\,\\Omega$', '$316.2\\,\\Omega$', '$400\\,\\Omega$', '$500\\,\\Omega$'],
        answer: 'B',
        explanation: '$$Z_c = \\sqrt{\\frac{L}{C}} = \\sqrt{\\frac{10^{-3}}{10^{-8}}} \\approx 316.23\\,\\Omega$$'
      },
      {
        number: 6,
        section: 'Core EE',
        topic: 'Power Systems',
        type: 'NAT',
        marks: 2,
        passage: 'A lossless 3-phase transmission line has the following per-phase parameters:\n\n| Parameter | Value |\n|---|---|\n| Inductance $L$ | $1.0\\,\\text{mH/km}$ |\n| Capacitance $C$ | $0.01\\,\\mu\\text{F/km}$ |\n| Receiving-end voltage $V_R$ | $400\\,\\text{kV}$ (line-to-line) |',
        text: 'For the same transmission line, calculate the Surge Impedance Loading (SIL) in $\\text{MW}$ (rounded to nearest integer).',
        answer: '505:507',
        tolerance: 1,
        explanation: '$$\\text{SIL} = \\frac{V_{LL}^2}{Z_c} = \\frac{400^2}{316.23} \\approx 505.96\\,\\text{MW}$$'
      },
      {
        number: 7,
        section: 'Core EE',
        topic: 'Electrical Machines',
        type: 'MCQ',
        marks: 2,
        text: 'A 4-pole, 50 Hz, 3-phase induction motor runs at 1440 rpm under full load. The frequency of rotor induced EMF is:',
        options: ['1.0 Hz', '2.0 Hz', '2.5 Hz', '4.0 Hz'],
        answer: 'B',
        explanation: '$N_s = 1500\\,\\text{rpm}$, slip $s = 0.04$, rotor frequency $f_r = s f = 2\\,\\text{Hz}$.'
      },
      {
        number: 8,
        section: 'Core EE',
        topic: 'Power Electronics',
        type: 'NAT',
        marks: 1,
        text: 'An ideal DC-DC buck converter operates in continuous conduction mode with input voltage $V_s = 48\\,\\text{V}$ and duty ratio $D = 0.375$. Find the average output voltage in Volts.',
        answer: '18',
        tolerance: 0.05,
        explanation: 'In CCM for an ideal buck converter, $V_o = D V_s = 0.375 \\times 48 = 18\\,\\text{V}$.'
      }
    ]
  };

  const res = validateExamJSON(JSON.stringify(samplePayload));
  if (!res.valid) throw new Error(res.errors.join('; '));
  return saveImportedExam(res.exam, res.questions);
}

export function openQuestionImporterModal({ onImported = null } = {}) {
  let lastImportedExam = null;

  openModal({
    title: 'Import Mock Test (Two-Prompt Workflow)',
    bodyHTML: `
      <div class="imp-tabs">
        <button type="button" class="imp-tab active" data-imp-tab="questions">1. Questions JSON</button>
        <button type="button" class="imp-tab" data-imp-tab="diagrams">2. Diagrams &amp; Auto-Crop</button>
        <button type="button" class="imp-tab" data-imp-tab="sample">Sample GATE EE</button>
      </div>

      <div id="imp-pane-questions">
        <div class="grid-2">
          <div class="field">
            <label class="field-label" for="imp-title">Exam Title (for Prompt)</label>
            <input id="imp-title" class="input" type="text" value="GATE EE Full Mock" />
          </div>
          <div class="field">
            <label class="field-label" for="imp-track">Exam Track</label>
            <input id="imp-track" class="input" type="text" value="GATE EE" />
          </div>
        </div>

        <div class="tt-step-head">
          <strong>Prompt 1 — Extract Questions &amp; Marking JSON</strong>
          <button type="button" class="btn btn-secondary btn-sm" id="imp-copy-q-prompt">Copy Prompt 1</button>
        </div>
        <textarea id="imp-q-prompt" class="textarea mono-small" rows="4" readonly></textarea>

        <div class="field" style="margin-top:12px">
          <label class="field-label" for="imp-q-json">Paste AI Questions JSON</label>
          <textarea id="imp-q-json" class="textarea mono-small" rows="6" placeholder='Paste JSON containing "title", "markingScheme", and "questions"...'></textarea>
        </div>
        <div id="imp-q-errors" class="tt-error-list"></div>
        <div id="imp-q-preview" class="imp-preview" hidden></div>

        <div class="action-row">
          <button type="button" class="btn btn-secondary btn-sm" id="imp-validate-btn">Validate JSON</button>
          <button type="button" class="btn btn-primary btn-sm" id="imp-save-exam-btn" disabled>Import Exam to Library</button>
        </div>
      </div>

      <div id="imp-pane-diagrams" hidden>
        <div class="field">
          <label class="field-label" for="imp-diag-exam">Target Exam for Diagrams</label>
          <select id="imp-diag-exam" class="select"></select>
        </div>

        <div class="tt-step-head">
          <strong>Prompt 2 — Extract Diagram Coordinates JSON</strong>
          <button type="button" class="btn btn-secondary btn-sm" id="imp-copy-c-prompt">Copy Prompt 2</button>
        </div>
        <textarea id="imp-c-prompt" class="textarea mono-small" rows="3" readonly>${escapeHTML(buildCoordinatesPrompt())}</textarea>

        <div class="card" style="margin-top:12px; padding:12px">
          <strong style="display:block; margin-bottom:6px">Option A: Upload Diagram ZIP or Image Files</strong>
          <p class="muted-small" style="margin-bottom:8px">Filenames become [IMG:key] keys (e.g. Q1_ckt.png → [IMG:Q1_ckt]). WebP-compressed locally.</p>
          <div class="action-row">
            <label class="btn btn-secondary btn-sm">Upload ZIP<input id="imp-zip-file" type="file" accept=".zip" hidden /></label>
            <label class="btn btn-ghost btn-sm">Upload Images<input id="imp-img-files" type="file" accept="image/*" multiple hidden /></label>
          </div>
        </div>

        <div class="card" style="margin-top:12px; padding:12px">
          <strong style="display:block; margin-bottom:6px">Option B: Auto-Crop from Exam PDF + coordinates.json</strong>
          <div class="field">
            <label class="field-label" for="imp-pdf-file">Select Source PDF (diagrams only; questions stay JSON-driven)</label>
            <input id="imp-pdf-file" class="input" type="file" accept=".pdf" />
          </div>
          <div class="field">
            <label class="field-label" for="imp-coords-json">Paste coordinates.json</label>
            <textarea id="imp-coords-json" class="textarea mono-small" rows="3" placeholder='[{"key":"Q1_ckt","page":1,"box_2d":[180,120,410,620]}]'></textarea>
          </div>
          <button type="button" class="btn btn-primary btn-sm" id="imp-autocrop-btn">Auto-Crop &amp; Cache WebP Diagrams</button>
          <div id="imp-crop-status" class="muted-small" style="margin-top:6px"></div>
        </div>
      </div>

      <div id="imp-pane-sample" hidden>
        <div class="empty-state" style="padding:20px">
          <h3>Built-In GATE EE Mini-Mock</h3>
          <p>Loads 8 Electrical Engineering questions across General Aptitude &amp; Core EE covering MCQ, MSQ, NAT, Markdown tables, passages, and LaTeX equations.</p>
          <div style="margin-top:14px">
            <button type="button" class="btn btn-primary" id="imp-load-sample-btn">Load Sample GATE EE Test</button>
          </div>
        </div>
      </div>
    `,
    onMount: async (card, close) => {
      card.style.width = 'min(760px, 100%)';

      let validated = null;
      const titleInp = card.querySelector('#imp-title');
      const trackInp = card.querySelector('#imp-track');
      const qPromptEl = card.querySelector('#imp-q-prompt');
      const qJsonEl = card.querySelector('#imp-q-json');
      const qErrEl = card.querySelector('#imp-q-errors');
      const qPrevEl = card.querySelector('#imp-q-preview');
      const saveBtn = card.querySelector('#imp-save-exam-btn');
      const diagSelect = card.querySelector('#imp-diag-exam');

      const refreshPrompt = () => {
        qPromptEl.value = buildQuestionsPrompt(titleInp.value.trim() || 'Mock Test', trackInp.value.trim() || 'GATE EE');
      };
      refreshPrompt();
      titleInp.addEventListener('input', refreshPrompt);
      trackInp.addEventListener('input', refreshPrompt);

      async function populateExamDropdown(preferId = null) {
        const exams = await db.getAll('exams');
        diagSelect.innerHTML = exams.length
          ? exams
              .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
              .map(
                (ex) =>
                  `<option value="${escapeHTML(ex.id)}" ${(preferId || lastImportedExam?.id) === ex.id ? 'selected' : ''}>${escapeHTML(ex.title)} (${ex.questionCount || 0} Qs)</option>`
              )
              .join('')
          : '<option value="">Import an exam first</option>';
      }
      await populateExamDropdown();

      const switchTab = (tab) => {
        card.querySelectorAll('[data-imp-tab]').forEach((b) => b.classList.toggle('active', b.dataset.impTab === tab));
        card.querySelector('#imp-pane-questions').hidden = tab !== 'questions';
        card.querySelector('#imp-pane-diagrams').hidden = tab !== 'diagrams';
        card.querySelector('#imp-pane-sample').hidden = tab !== 'sample';
        if (tab === 'diagrams') populateExamDropdown();
      };

      card.querySelectorAll('[data-imp-tab]').forEach((btn) => {
        btn.addEventListener('click', () => switchTab(btn.dataset.impTab));
      });

      card.querySelector('#imp-copy-q-prompt').onclick = async () => {
        await navigator.clipboard.writeText(qPromptEl.value).catch(() => {});
        toast('Prompt 1 copied', 'success');
      };

      card.querySelector('#imp-copy-c-prompt').onclick = async () => {
        await navigator.clipboard.writeText(card.querySelector('#imp-c-prompt').value).catch(() => {});
        toast('Prompt 2 copied', 'success');
      };

      card.querySelector('#imp-validate-btn').onclick = () => {
        const res = validateExamJSON(qJsonEl.value);
        if (!res.valid) {
          validated = null;
          saveBtn.disabled = true;
          qPrevEl.hidden = true;
          qErrEl.innerHTML = res.errors.map((e) => `<div>${escapeHTML(e)}</div>`).join('');
          return;
        }
        validated = res;
        qErrEl.innerHTML = '';
        saveBtn.disabled = false;
        qPrevEl.hidden = false;
        qPrevEl.innerHTML = `<strong>Ready to import:</strong> ${escapeHTML(res.exam.title)} · ${res.questions.length} questions · ${res.exam.durationMinutes} min · Sections: ${escapeHTML(res.exam.sections.join(', '))}`;
      };

      saveBtn.onclick = async () => {
        if (!validated) return;
        const saved = await saveImportedExam(validated.exam, validated.questions);
        lastImportedExam = saved;
        toast(`Imported "${saved.title}" (${saved.questionCount} Qs)`, 'success');
        if (onImported) onImported(saved);
        await populateExamDropdown(saved.id);
        switchTab('diagrams');
      };

      card.querySelector('#imp-zip-file').onchange = async (e) => {
        const file = e.target.files?.[0];
        const examId = diagSelect.value;
        if (!file || !examId) return toast('Select a target exam first', 'error');
        try {
          const { count } = await importDiagramsFromZip(examId, file);
          toast(`Cached ${count} WebP diagrams from ZIP`, 'success');
        } catch (err) { toast(err.message, 'error'); }
      };

      card.querySelector('#imp-img-files').onchange = async (e) => {
        const examId = diagSelect.value;
        if (!examId) return toast('Select a target exam first', 'error');
        const { count } = await importDiagramImages(examId, e.target.files);
        toast(`Cached ${count} WebP diagram images`, 'success');
      };

      card.querySelector('#imp-autocrop-btn').onclick = async () => {
        const examId = diagSelect.value;
        const pdfFile = card.querySelector('#imp-pdf-file').files?.[0];
        const coordsRaw = card.querySelector('#imp-coords-json').value.trim();
        const statusEl = card.querySelector('#imp-crop-status');
        if (!examId) return toast('Select a target exam first', 'error');
        if (!pdfFile) return toast('Choose a PDF file first', 'error');
        if (!coordsRaw) return toast('Paste coordinates.json first', 'error');

        try {
          const coords = JSON.parse(stripJsonFences(coordsRaw));
          statusEl.textContent = 'Rendering PDF pages and cropping diagrams...';
          const { count } = await autoCropFromPdf(examId, pdfFile, coords, {
            onProgress: (done, total, key) => { statusEl.textContent = `Cropped ${done}/${total}: ${key}`; }
          });
          statusEl.textContent = `Done — cached ${count} WebP diagrams locally.`;
          toast(`Auto-cropped ${count} diagrams`, 'success');
        } catch (err) {
          statusEl.textContent = `Error: ${err.message}`;
          toast(err.message, 'error');
        }
      };

      card.querySelector('#imp-load-sample-btn').onclick = async () => {
        const saved = await importSampleGateEETest();
        toast(`Loaded "${saved.title}"`, 'success');
        if (onImported) onImported(saved);
        close();
      };
    },
    actions: [{ label: 'Close', className: 'btn-ghost', onClick: (close) => close() }]
  });
}
