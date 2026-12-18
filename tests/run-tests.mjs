import assert from 'node:assert/strict';

globalThis.window ??= {};
globalThis.document ??= {};
globalThis.localStorage ??= { getItem: () => null, setItem: () => {} };

const { validateTimetablePayload } = await import('../js/timetable-importer.js');
const { evaluateQuestion, scoreAttempt } = await import('../js/marking.js');
const { validateExamJSON } = await import('../js/question-importer.js');
const { validateSyllabusJSON } = await import('../js/syllabus-importer.js');
const { normalizeText, searchDocumentsByKeyword } = await import('../js/keyword-index.js');
const { detectLegacyFormat } = await import('../js/legacy-import.js');

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('Timetable validator accepts valid non-overlapping slots', () => {
  const payload = JSON.stringify({
    profileName: 'GATE Regular',
    slots: [
      { start: '05:00', end: '05:45', title: 'Formulas', category: 'Revision', subject: 'Power Systems', days: ['Mon', 'Tue'], strictAlarm: true },
      { start: '05:45', end: '06:30', title: 'Home Workout', category: 'Workout', subject: '', days: ['Mon', 'Tue'], strictAlarm: false }
    ]
  });
  const res = validateTimetablePayload(payload);
  assert.equal(res.valid, true);
  assert.equal(res.rows.length, 2);
  assert.equal(res.rows[0].errors.length, 0);
});

test('Timetable validator catches overlaps, bad HH:MM, and end <= start', () => {
  const payload = {
    profileName: 'Broken Plan',
    slots: [
      { start: '06:00', end: '08:00', title: 'Networks', category: 'Study', days: ['Mon'] },
      { start: '07:30', end: '09:00', title: 'Control', category: 'Study', days: ['Mon'] },
      { start: '10:00', end: '09:00', title: 'Reversed', category: 'InvalidCat', days: ['BadDay'] }
    ]
  };
  const res = validateTimetablePayload(payload);
  assert.equal(res.valid, false);
  assert.ok(res.rows[0].errors.some((e) => e.includes('Overlaps')));
  assert.ok(res.rows[1].errors.some((e) => e.includes('Overlaps')));
  assert.ok(res.rows[2].errors.some((e) => e.includes('after start')));
  assert.ok(res.rows[2].errors.some((e) => e.includes('Category')));
  assert.ok(res.rows[2].errors.some((e) => e.includes('Invalid days')));
});

test('Marking engine scores MCQ negative marking, MSQ exact set, and NAT range accurately', () => {
  const exam = {
    markingScheme: [
      { section: 'Core EE', type: 'MCQ', marks: 1, positive: 1, negative: 1 / 3 },
      { section: 'Core EE', type: 'MCQ', marks: 2, positive: 2, negative: 2 / 3 },
      { section: 'Core EE', type: 'MSQ', marks: 2, positive: 2, negative: 0 },
      { section: 'Core EE', type: 'NAT', marks: 2, positive: 2, negative: 0 }
    ]
  };

  const questions = [
    { id: 'q1', section: 'Core EE', topic: 'Networks', type: 'MCQ', marks: 1, answer: 'A' },
    { id: 'q2', section: 'Core EE', topic: 'Machines', type: 'MCQ', marks: 2, answer: 'B' },
    { id: 'q3', section: 'Core EE', topic: 'Control', type: 'MSQ', marks: 2, answer: ['A', 'C'] },
    { id: 'q4', section: 'Core EE', topic: 'Power', type: 'NAT', marks: 2, answer: '316.1:316.3' },
    { id: 'q5', section: 'Core EE', topic: 'Signals', type: 'NAT', marks: 2, answer: '18', tolerance: 0.1 }
  ];

  const responses = { q1: 'A', q2: 'D', q3: ['C', 'A'], q4: '316.23' };
  const timeSpent = { q1: 30, q2: 45, q3: 60, q4: 90, q5: 15 };

  const scored = scoreAttempt(exam, questions, responses, timeSpent);
  assert.equal(scored.correctCount, 3);
  assert.equal(scored.incorrectCount, 1);
  assert.equal(scored.unattemptedCount, 1);
  assert.equal(scored.maxScore, 9);
  assert.equal(scored.totalScore, 4.33);
  assert.equal(scored.accuracy, 75);
  assert.equal(scored.totalTimeSec, 240);

  const partialMsq = evaluateQuestion(questions[2], ['A'], exam);
  assert.equal(partialMsq.status, 'incorrect');
  assert.equal(partialMsq.marksAwarded, 0);
});

test('Question importer validates fenced JSON and normalizes options', () => {
  const fenced = '```json\n' + JSON.stringify({
    title: 'Quick Test',
    durationMinutes: 30,
    questions: [
      { section: 'GA', type: 'MCQ', marks: 1, text: '2+2=?', options: ['3', '4'], answer: 'B' }
    ]
  }) + '\n```';

  const res = validateExamJSON(fenced);
  assert.equal(res.valid, true);
  assert.equal(res.exam.questionCount, 1);
  assert.equal(res.questions[0].options[1].key, 'B');
});

test('Syllabus importer parses 3-level hierarchy cleanly', () => {
  const raw = JSON.stringify({
    trackName: 'TSPSC AE',
    sections: [
      { title: 'Power Systems', topics: [{ title: 'Faults', subtopics: ['Symmetrical', 'Sequence Networks'] }] }
    ]
  });
  const res = validateSyllabusJSON(raw);
  assert.equal(res.valid, true);
  assert.equal(res.previewCounts.sections, 1);
  assert.equal(res.previewCounts.topics, 1);
  assert.equal(res.previewCounts.subtopics, 2);
});

test('Keyword index preserves Telugu vowel signs and ranks relevant diary entries', () => {
  const norm = normalizeText('కృతజ్ఞతతో కొత్త ఉదయం!!');
  assert.equal(norm, 'కృతజ్ఞతతో కొత్త ఉదయం');

  const docs = [
    { id: 'd1', title: 'ఉదయం ప్రార్థన', text: 'కృతజ్ఞతతో ఈరోజు పవర్ సిస్టమ్స్ చదివాను', updatedAt: 2 },
    { id: 'd2', title: 'Control Notes', text: 'Root locus centroid formula and Bode plot phase margin', updatedAt: 1 }
  ];

  const teHits = searchDocumentsByKeyword(docs, 'కృతజ్ఞత');
  assert.equal(teHits.length, 1);
  assert.equal(teHits[0].id, 'd1');

  const enHits = searchDocumentsByKeyword(docs, 'bode margin');
  assert.equal(enHits.length, 1);
  assert.equal(enHits[0].id, 'd2');
});

test('Legacy format detector distinguishes Jonathan, Zoraph, and combined backups', () => {
  assert.equal(detectLegacyFormat({ diary: [], slots: [] }), 'jonathan');
  assert.equal(detectLegacyFormat({ tests: [], attempts: [] }), 'zoraph');
  assert.equal(detectLegacyFormat({ diary: [], tests: [] }), 'combined');
  assert.equal(detectLegacyFormat({ hello: 'world' }), 'unknown');
});

test('ZIP backup archive structure round-trips JSON + binary diagram blobs via JSZip', async () => {
  let JSZip;
  try {
    const mod = await import('jszip');
    JSZip = mod.default || mod;
  } catch {
    console.log('  (skipped JSZip round-trip — run npm install first)');
    return;
  }

  const zip = new JSZip();
  const sampleManifest = { app: 'Jedidiah', formatVersion: 1, exportedAt: Date.now(), storeCounts: { exams: 1, diagrams: 1 } };
  const fakeDiagramBytes = new Uint8Array([82, 73, 70, 70, 0, 1, 2, 3]);

  zip.file('manifest.json', JSON.stringify(sampleManifest));
  zip.file('data/exams.json', JSON.stringify([{ id: 'ex1', title: 'GATE EE', updatedAt: 100 }]));
  zip.file('blobs/diagrams/ex1__fig1.webp', fakeDiagramBytes);

  const archiveBuf = await zip.generateAsync({ type: 'uint8array' });
  const reloaded = await JSZip.loadAsync(archiveBuf);

  assert.equal(JSON.parse(await reloaded.file('manifest.json').async('text')).app, 'Jedidiah');
  assert.equal(JSON.parse(await reloaded.file('data/exams.json').async('text'))[0].title, 'GATE EE');
  assert.deepEqual(Array.from(await reloaded.file('blobs/diagrams/ex1__fig1.webp').async('uint8array')), Array.from(fakeDiagramBytes));
});

let passed = 0;
let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    passed++;
    console.log(`✓ ${t.name}`);
  } catch (err) {
    failed++;
    console.error(`✗ ${t.name}\n  ${err.stack || err.message}`);
  }
}

console.log(`\nJedidiah Test Summary: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
