import { db } from './core/db.js';
import { uid } from './core/util.js';

const FALLBACK_VERSES = [
  { ref: 'Proverbs 16:3', text: 'Commit thy works unto the LORD, and thy thoughts shall be established.' },
  { ref: 'Joshua 1:9', text: 'Be strong and of a good courage; be not afraid, neither be thou dismayed.' },
  { ref: 'Psalm 118:24', text: 'This is the day which the LORD hath made; we will rejoice and be glad in it.' },
  { ref: 'Isaiah 26:3', text: 'Thou wilt keep him in perfect peace, whose mind is stayed on thee.' }
];

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function pickWeighted(items, weightFn) {
  if (!items.length) return null;
  const weights = items.map((x) => Math.max(0.1, Number(weightFn(x)) || 1));
  const total = weights.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  for (let i = 0; i < items.length; i++) {
    r -= weights[i];
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

export function generateMathChallenge(difficulty = 'medium') {
  if (difficulty === 'easy') {
    const a = randInt(12, 48);
    const b = randInt(9, 39);
    const add = Math.random() > 0.4;
    const ans = add ? a + b : Math.max(a, b) - Math.min(a, b);
    const prompt = add ? `${a} + ${b} = ?` : `${Math.max(a, b)} − ${Math.min(a, b)} = ?`;
    return { id: uid('ch'), type: 'math', difficulty, prompt, answer: String(ans), hint: 'Enter the exact integer.' };
  }

  if (difficulty === 'hard') {
    const a = randInt(11, 24);
    const b = randInt(6, 15);
    const c = randInt(14, 59);
    return {
      id: uid('ch'),
      type: 'math',
      difficulty,
      prompt: `(${a} × ${b}) − ${c} = ?`,
      answer: String(a * b - c),
      hint: 'Multiply first, then subtract.'
    };
  }

  const a = randInt(7, 19);
  const b = randInt(4, 12);
  const c = randInt(8, 35);
  return {
    id: uid('ch'),
    type: 'math',
    difficulty: 'medium',
    prompt: `${a} × ${b} + ${c} = ?`,
    answer: String(a * b + c),
    hint: 'Compute product then add.'
  };
}

async function generateMistakeChallenge() {
  const mistakes = await db.getAll('mistakes');
  if (!mistakes.length) return null;

  const now = Date.now();
  const chosen = pickWeighted(mistakes, (m) => {
    const wrongWeight = 1 + (Number(m.wrongCount) || 1) * 1.5;
    const ageDays = Math.max(0, (now - (m.updatedAt || now)) / 86400000);
    return wrongWeight / (1 + ageDays * 0.12);
  });
  if (!chosen) return null;

  if (chosen.questionId) {
    const q = await db.get('questions', chosen.questionId);
    const qType = String(q?.type || 'MCQ').toUpperCase();
    if (q && qType === 'MCQ' && Array.isArray(q.options) && q.options.length >= 2 && q.answer !== undefined) {
      const correctStr = Array.isArray(q.answer) ? String(q.answer[0]) : String(q.answer);
      return {
        id: uid('ch'),
        type: 'mistakes',
        mode: 'mcq',
        topic: chosen.topic || q.topic || 'Mistake Log',
        prompt: q.text || 'Recall the correct option for this past mistake:',
        options: q.options.map((opt, idx) => ({
          key: typeof opt === 'object' && opt.key ? String(opt.key).toUpperCase() : String.fromCharCode(65 + idx),
          text: typeof opt === 'string' ? opt : opt.text || String(opt)
        })),
        answer: correctStr.trim().toUpperCase(),
        note: chosen.note || ''
      };
    }

    if (q && qType === 'MSQ' && Array.isArray(q.answer)) {
      const optSummary = (q.options || [])
        .map((o, idx) => `${typeof o === 'object' && o.key ? o.key : String.fromCharCode(65 + idx)}: ${typeof o === 'string' ? o : o.text}`)
        .join(' | ');
      return {
        id: uid('ch'),
        type: 'mistakes',
        mode: 'msq-text',
        topic: chosen.topic || q.topic || 'Mistake Log (MSQ)',
        prompt: `${q.text}\n(${optSummary})`,
        answer: q.answer.map((k) => String(k).trim().toUpperCase()).sort().join(','),
        hint: 'Type all correct option letters separated by commas (e.g., A,B,D).'
      };
    }
  }

  const keyAnswer = String(chosen.answer || chosen.keyTerm || '').trim();
  if (keyAnswer) {
    return {
      id: uid('ch'),
      type: 'mistakes',
      mode: 'text',
      topic: chosen.topic || 'Mistake Recall',
      prompt: chosen.prompt || chosen.note || `Recall the fix for: ${chosen.topic}`,
      answer: keyAnswer,
      hint: 'Type the key answer from your mistake log.'
    };
  }
  return null;
}

async function generateFormulaChallenge() {
  const formulas = await db.getAll('formulas');
  if (!formulas.length) return null;

  const chosen = formulas[randInt(0, formulas.length - 1)];
  if (!chosen) return null;

  if (formulas.length >= 4) {
    const distractors = formulas.filter((f) => f.id !== chosen.id).sort(() => Math.random() - 0.5).slice(0, 3);
    const pool = [chosen, ...distractors].sort(() => Math.random() - 0.5);
    const correctIdx = pool.findIndex((f) => f.id === chosen.id);

    return {
      id: uid('ch'),
      type: 'formulas',
      mode: 'mcq',
      topic: chosen.topic || 'Formula Recall',
      prompt: `Select the correct formula for: ${chosen.title || chosen.name}`,
      options: pool.map((f, idx) => ({
        key: String.fromCharCode(65 + idx),
        text: f.expression || f.formula || f.summary || ''
      })),
      answer: String.fromCharCode(65 + correctIdx)
    };
  }

  return {
    id: uid('ch'),
    type: 'formulas',
    mode: 'text',
    topic: chosen.topic || 'Formula Recall',
    prompt: `Type the formula for: ${chosen.title || chosen.name}`,
    answer: String(chosen.expression || chosen.formula || '').trim(),
    hint: chosen.hint || 'Match the formula expression.'
  };
}

async function generateVerseChallenge() {
  const words = await db.getByIndex('word', 'kind', 'verse');
  const pool = words.length ? words : FALLBACK_VERSES;
  const chosen = pool[randInt(0, pool.length - 1)];
  const text = String(chosen.body || chosen.text || '').trim();

  return {
    id: uid('ch'),
    type: 'verse',
    ref: chosen.ref || chosen.title || 'Daily Verse',
    prompt: text,
    answer: text,
    hint: 'Type the verse accurately (punctuation & case flexible).'
  };
}

function generateShakeChallenge(difficulty = 'medium') {
  const targetShakes = difficulty === 'hard' ? 28 : difficulty === 'easy' ? 12 : 20;
  return {
    id: uid('ch'),
    type: 'shake',
    difficulty,
    targetShakes,
    prompt: `Shake your device vigorously ${targetShakes} times to dismiss.`,
    answer: String(targetShakes)
  };
}

export async function buildChallengePack({ challengeMix = ['math'], difficulty = 'medium', count = 2 } = {}) {
  const mix = Array.isArray(challengeMix) && challengeMix.length ? challengeMix : ['math'];
  const total = Math.max(1, Math.min(5, count));
  const pack = [];

  for (let i = 0; i < total; i++) {
    const kind = mix[i % mix.length];
    let item = null;
    if (kind === 'mistakes') item = await generateMistakeChallenge();
    else if (kind === 'formulas') item = await generateFormulaChallenge();
    else if (kind === 'verse') item = await generateVerseChallenge();
    else if (kind === 'shake') item = generateShakeChallenge(difficulty);

    if (!item) item = generateMathChallenge(difficulty);
    pack.push(item);
  }
  return pack;
}

function normalizeForCompare(str = '') {
  return String(str).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function verifyChallengeAnswer(challenge, userInput) {
  if (!challenge) return true;
  if (challenge.type === 'shake') return Number(userInput) >= Number(challenge.targetShakes || 15);
  if (challenge.mode === 'mcq') {
    return String(userInput || '').trim().toUpperCase() === String(challenge.answer || '').trim().toUpperCase();
  }
  if (challenge.mode === 'msq-text') {
    const got = String(userInput || '').toUpperCase().match(/[A-Z]/g)?.sort().join(',') || '';
    const exp = String(challenge.answer || '').toUpperCase().match(/[A-Z]/g)?.sort().join(',') || '';
    return exp.length > 0 && got === exp;
  }
  if (challenge.type === 'math') {
    return Number(String(userInput || '').trim()) === Number(challenge.answer);
  }
  if (challenge.type === 'verse') {
    const expected = normalizeForCompare(challenge.answer);
    const actual = normalizeForCompare(userInput);
    return actual.length > 0 && actual === expected;
  }
  const normA = String(challenge.answer || '').replace(/\s+/g, '').toLowerCase();
  const normB = String(userInput || '').replace(/\s+/g, '').toLowerCase();
  return normA.length > 0 && normA === normB;
}
