import { escapeHTML } from './core/util.js';
import { getDiagramUrl } from './diagrams.js';

let mathJaxPromise = null;

function loadMathJax() {
  if (window.MathJax?.typesetPromise) return Promise.resolve(window.MathJax);
  if (mathJaxPromise) return mathJaxPromise;

  window.MathJax = {
    tex: {
      inlineMath: [['$', '$'], ['\\(', '\\)']],
      displayMath: [['$$', '$$'], ['\\[', '\\]']]
    },
    svg: { fontCache: 'global' },
    startup: { typeset: false }
  };

  mathJaxPromise = new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = './vendor/mathjax-tex-svg/tex-svg.js';
    script.async = true;
    script.onload = () => resolve(window.MathJax || null);
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
  });

  return mathJaxPromise;
}

export async function typesetMath(containerEl) {
  if (!containerEl) return;
  const text = containerEl.textContent || '';
  if (!/(\$|\\\(|\\\[)/.test(text)) return;

  const mj = await loadMathJax();
  if (mj?.typesetPromise) {
    try { await mj.typesetPromise([containerEl]); } catch (err) { console.warn('[MathJax]', err); }
  }
}

function parseMarkdownTables(text) {
  const lines = text.split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const next = lines[i + 1] || '';

    if (line.includes('|') && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(next)) {
      const splitRow = (row) =>
        row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

      const headers = splitRow(line);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        bodyRows.push(splitRow(lines[i]));
        i++;
      }

      const thead = `<thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${bodyRows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody>`;
      out.push(`<div class="rc-table-wrap"><table class="rc-table">${thead}${tbody}</table></div>`);
      continue;
    }

    out.push(line);
    i++;
  }
  return out.join('\n');
}

export function renderRichHTML(rawText = '') {
  if (!rawText) return '';

  const mathTokens = [];
  let protectedStr = String(rawText).replace(
    /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?!\s)[^$\n]+?(?<!\s)\$)/g,
    (match) => {
      const idx = mathTokens.length;
      mathTokens.push(match);
      return `@@MATH_${idx}@@`;
    }
  );

  let html = escapeHTML(protectedStr);
  html = html.replace(/```(?:\w+)?\n([\s\S]*?)```/g, (_, code) => `<pre class="rc-pre"><code>${code}</code></pre>`);
  html = parseMarkdownTables(html);
  html = html.replace(/`([^`\n]+)`/g, '<code class="rc-code">$1</code>');
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

  html = html.replace(/\[IMG:([^\]]+)\]/gi, (_, key) => {
    const clean = key.trim();
    return `<figure class="rc-figure" data-img-key="${escapeHTML(clean)}"><div class="rc-figure-placeholder">Loading diagram: ${escapeHTML(clean)}...</div></figure>`;
  });

  html = html.replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br/>');
  html = `<div class="rc-body"><p>${html}</p></div>`;
  html = html.replace(/@@MATH_(\d+)@@/g, (_, idx) => escapeHTML(mathTokens[Number(idx)] || ''));

  return html;
}

export async function hydrateRichContent(containerEl, examId) {
  if (!containerEl) return;

  const figures = containerEl.querySelectorAll('.rc-figure[data-img-key]');
  for (const fig of figures) {
    const key = fig.dataset.imgKey;
    if (!key) continue;
    const url = examId ? await getDiagramUrl(examId, key) : null;
    if (url) {
      fig.innerHTML = `<img class="rc-img" src="${url}" alt="Diagram ${escapeHTML(key)}" loading="lazy" /><figcaption class="rc-caption">${escapeHTML(key)}</figcaption>`;
    } else {
      fig.innerHTML = `<div class="rc-figure-missing">Diagram missing: <strong>${escapeHTML(key)}</strong> — upload via Diagram Manager</div>`;
    }
  }

  await typesetMath(containerEl);
}
