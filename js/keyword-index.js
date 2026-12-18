export function normalizeText(raw = '') {
  return String(raw || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'was', 'were',
  'are', 'not', 'but', 'into', 'about', 'what', 'when', 'where', 'which', 'your'
]);

export function tokenize(raw = '') {
  const norm = normalizeText(raw);
  if (!norm) return [];
  return norm.split(' ').filter((tok) => tok.length >= 2 && !STOPWORDS.has(tok));
}

export function scoreKeywordDocument(doc, queryRaw, queryTokens) {
  const normQuery = normalizeText(queryRaw);
  if (!normQuery || !queryTokens.length) return 0;

  const titleNorm = normalizeText(doc.title || '');
  const bodyNorm = normalizeText(doc.text || '');
  const combinedNorm = `${titleNorm} ${bodyNorm}`.trim();
  if (!combinedNorm) return 0;

  let score = 0;

  if (normQuery.length >= 3 && combinedNorm.includes(normQuery)) {
    score += titleNorm.includes(normQuery) ? 4.5 : 2.8;
  }

  const docTokens = tokenize(combinedNorm);
  const titleTokens = tokenize(titleNorm);

  let matchedQueryTerms = 0;

  for (const qTok of queryTokens) {
    let tf = 0;
    let prefixHits = 0;

    for (const dTok of docTokens) {
      if (dTok === qTok) tf += 1;
      else if (dTok.startsWith(qTok) || (qTok.length >= 4 && dTok.includes(qTok))) prefixHits += 1;
    }

    if (tf > 0 || prefixHits > 0) {
      matchedQueryTerms++;
      const tfWeight = tf > 0 ? 1 + Math.log(1 + tf) : 0;
      const prefixWeight = Math.min(1.1, prefixHits * 0.55);
      score += tfWeight + prefixWeight;

      if (titleTokens.some((t) => t === qTok || t.startsWith(qTok))) {
        score += 1.4;
      }
    }
  }

  const coverage = matchedQueryTerms / queryTokens.length;
  score *= 0.45 + 0.55 * coverage;
  return Math.round(score * 1000) / 1000;
}

export function extractSnippet(rawText = '', queryTokens = [], maxLen = 180) {
  const clean = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;

  const lower = clean.toLowerCase();
  let bestPos = 0;
  for (const tok of queryTokens) {
    const idx = lower.indexOf(tok.toLowerCase());
    if (idx >= 0) {
      bestPos = Math.max(0, idx - 45);
      break;
    }
  }

  const slice = clean.slice(bestPos, bestPos + maxLen).trim();
  return `${bestPos > 0 ? '…' : ''}${slice}${bestPos + maxLen < clean.length ? '…' : ''}`;
}

export function searchDocumentsByKeyword(documents = [], queryRaw = '', limit = 30) {
  const queryTokens = tokenize(queryRaw);
  if (!queryTokens.length) return [];

  const scored = [];
  for (const doc of documents) {
    const keywordScore = scoreKeywordDocument(doc, queryRaw, queryTokens);
    if (keywordScore > 0) {
      scored.push({
        ...doc,
        keywordScore,
        snippet: extractSnippet(doc.text, queryTokens)
      });
    }
  }

  scored.sort((a, b) => b.keywordScore - a.keywordScore || (b.updatedAt || 0) - (a.updatedAt || 0));
  return scored.slice(0, limit);
}
