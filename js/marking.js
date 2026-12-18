export const DEFAULT_MARKING_RULES = [
  { section: '*', type: 'MCQ', marks: 1, positive: 1, negative: 1 / 3 },
  { section: '*', type: 'MCQ', marks: 2, positive: 2, negative: 2 / 3 },
  { section: '*', type: 'MSQ', marks: 1, positive: 1, negative: 0 },
  { section: '*', type: 'MSQ', marks: 2, positive: 2, negative: 0 },
  { section: '*', type: 'NAT', marks: 1, positive: 1, negative: 0 },
  { section: '*', type: 'NAT', marks: 2, positive: 2, negative: 0 }
];

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function getQuestionRule(question, exam = null) {
  const qType = String(question?.type || 'MCQ').toUpperCase();
  const qSection = String(question?.section || 'General').trim();
  const qMarks = Number(question?.marks || question?.marksTier || 1);

  if (Number.isFinite(question?.positive) && Number.isFinite(question?.negative)) {
    return {
      positive: Number(question.positive),
      negative: Math.abs(Number(question.negative))
    };
  }

  const rules = Array.isArray(exam?.markingScheme) && exam.markingScheme.length
    ? exam.markingScheme
    : DEFAULT_MARKING_RULES;

  const matchers = [
    (r) => r.section === qSection && r.type === qType && Number(r.marks) === qMarks,
    (r) => (r.section === '*' || !r.section) && r.type === qType && Number(r.marks) === qMarks,
    (r) => r.section === qSection && r.type === qType && !r.marks,
    (r) => (r.section === '*' || !r.section) && r.type === qType
  ];

  for (const fn of matchers) {
    const hit = rules.find(fn);
    if (hit) {
      return {
        positive: Number.isFinite(hit.positive) ? Number(hit.positive) : qMarks,
        negative: Number.isFinite(hit.negative) ? Math.abs(Number(hit.negative)) : 0
      };
    }
  }

  return {
    positive: qMarks,
    negative: qType === 'MCQ' ? qMarks / 3 : 0
  };
}

export function isResponseEmpty(type, response) {
  if (response === null || response === undefined) return true;
  if (type === 'MSQ') return !Array.isArray(response) || response.length === 0;
  return String(response).trim() === '';
}

function parseNATSpec(answer, tolerance = 0.01) {
  if (answer && typeof answer === 'object' && !Array.isArray(answer)) {
    const min = Number(answer.min);
    const max = Number(answer.max);
    if (Number.isFinite(min) && Number.isFinite(max)) return { min, max };
  }

  if (Array.isArray(answer) && answer.length === 2) {
    const min = Number(answer[0]);
    const max = Number(answer[1]);
    if (Number.isFinite(min) && Number.isFinite(max)) return { min, max };
  }

  const str = String(answer ?? '').trim();
  const rangeMatch = str.match(/^(-?\d+(?:\.\d+)?)\s*(?::|to|–|-)\s*(-?\d+(?:\.\d+)?)$/i);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }

  const exact = Number(str);
  const tol = Number.isFinite(Number(tolerance)) ? Math.abs(Number(tolerance)) : 0.01;
  if (Number.isFinite(exact)) {
    return { min: exact - tol, max: exact + tol };
  }
  return null;
}

export function evaluateQuestion(question, response, exam = null) {
  const type = String(question?.type || 'MCQ').toUpperCase();
  const rule = getQuestionRule(question, exam);

  if (isResponseEmpty(type, response)) {
    return { status: 'unattempted', marksAwarded: 0, maxMarks: rule.positive, rule };
  }

  let isCorrect = false;

  if (type === 'MCQ') {
    const expected = String(Array.isArray(question.answer) ? question.answer[0] : question.answer)
      .trim()
      .toUpperCase();
    const actual = String(response).trim().toUpperCase();
    isCorrect = expected !== '' && actual === expected;
  } else if (type === 'MSQ') {
    const expectedArr = (Array.isArray(question.answer)
      ? question.answer
      : String(question.answer || '').split(',')
    )
      .map((x) => String(x).trim().toUpperCase())
      .filter(Boolean)
      .sort();

    const actualArr = (Array.isArray(response) ? response : [response])
      .map((x) => String(x).trim().toUpperCase())
      .filter(Boolean)
      .sort();

    isCorrect =
      expectedArr.length > 0 &&
      expectedArr.length === actualArr.length &&
      expectedArr.every((val, i) => val === actualArr[i]);
  } else if (type === 'NAT') {
    const userNum = Number(String(response).trim());
    const spec = parseNATSpec(question.answer, question.tolerance ?? 0.01);
    if (Number.isFinite(userNum) && spec) {
      isCorrect = userNum >= spec.min - 1e-9 && userNum <= spec.max + 1e-9;
    }
  }

  return {
    status: isCorrect ? 'correct' : 'incorrect',
    marksAwarded: isCorrect ? rule.positive : -rule.negative,
    maxMarks: rule.positive,
    rule
  };
}

export function scoreAttempt(exam, questions = [], responses = {}, timeSpentMap = {}) {
  let totalScore = 0;
  let maxScore = 0;
  let correctCount = 0;
  let incorrectCount = 0;
  let unattemptedCount = 0;
  let totalTimeSec = 0;

  const sectionMap = new Map();
  const perQuestion = [];

  for (const q of questions) {
    const resp = responses[q.id];
    const evalRes = evaluateQuestion(q, resp, exam);
    const secSpent = Math.max(0, Math.round(Number(timeSpentMap[q.id] || 0)));

    totalScore += evalRes.marksAwarded;
    maxScore += evalRes.maxMarks;
    totalTimeSec += secSpent;

    if (evalRes.status === 'correct') correctCount++;
    else if (evalRes.status === 'incorrect') incorrectCount++;
    else unattemptedCount++;

    const section = q.section || 'General';
    if (!sectionMap.has(section)) {
      sectionMap.set(section, {
        section, total: 0, attempted: 0, correct: 0, incorrect: 0, score: 0, maxScore: 0, timeSec: 0
      });
    }

    const st = sectionMap.get(section);
    st.total++;
    st.maxScore += evalRes.maxMarks;
    st.score += evalRes.marksAwarded;
    st.timeSec += secSpent;
    if (evalRes.status !== 'unattempted') st.attempted++;
    if (evalRes.status === 'correct') st.correct++;
    if (evalRes.status === 'incorrect') st.incorrect++;

    perQuestion.push({
      questionId: q.id,
      section,
      topic: q.topic || section,
      type: q.type,
      response: resp ?? null,
      status: evalRes.status,
      marksAwarded: round2(evalRes.marksAwarded),
      maxMarks: round2(evalRes.maxMarks),
      timeSec: secSpent
    });
  }

  const attemptedCount = correctCount + incorrectCount;
  const accuracy = attemptedCount > 0 ? round2((correctCount / attemptedCount) * 100) : 0;

  const sectionStats = Array.from(sectionMap.values()).map((s) => ({
    ...s,
    score: round2(s.score),
    maxScore: round2(s.maxScore),
    accuracy: s.attempted > 0 ? round2((s.correct / s.attempted) * 100) : 0
  }));

  return {
    totalScore: round2(totalScore),
    maxScore: round2(maxScore),
    percentage: maxScore > 0 ? round2((totalScore / maxScore) * 100) : 0,
    accuracy,
    totalQuestions: questions.length,
    attemptedCount,
    correctCount,
    incorrectCount,
    unattemptedCount,
    totalTimeSec,
    sectionStats,
    perQuestion
  };
}
