import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, escapeHTML } from './core/util.js';
import { openModal, toast } from './core/ui.js';
import { renderRichHTML, hydrateRichContent } from './rich-content.js';

export async function listFormulas({ topic = 'ALL', search = '' } = {}) {
  const all = await db.getAll('formulas');
  const q = String(search || '').trim().toLowerCase();

  return all
    .filter((f) => {
      if (topic && topic !== 'ALL' && f.topic !== topic) return false;
      if (q) {
        const hay = `${f.title || ''} ${f.topic || ''} ${f.expression || ''} ${f.notes || ''} ${(f.tags || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => Number(Boolean(a.mastered)) - Number(Boolean(b.mastered)) || (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function saveFormulaCard(input) {
  const title = String(input.title || '').trim();
  const expression = String(input.expression || '').trim();
  if (!title || !expression) throw new Error('Both formula name and expression are required.');

  const tags = Array.isArray(input.tags)
    ? input.tags.filter(Boolean)
    : String(input.tags || '').split(',').map((t) => t.trim()).filter(Boolean);

  const existing = input.id ? await db.get('formulas', input.id) : null;
  const record = {
    id: existing?.id || uid('form'),
    topic: String(input.topic || 'General').trim() || 'General',
    title,
    expression,
    hint: String(input.hint || '').trim(),
    notes: String(input.notes || '').trim(),
    tags,
    mastered: Boolean(input.mastered ?? existing?.mastered ?? false),
    createdAt: existing?.createdAt || Date.now()
  };

  await db.put('formulas', record);
  bus.emit('formulas:changed', { id: record.id });
  bus.emit('alarms:resync-needed', { reason: 'formula-saved' });
  return record;
}

export async function toggleFormulaMastered(id) {
  const existing = await db.get('formulas', id);
  if (!existing) return null;
  const updated = { ...existing, mastered: !existing.mastered };
  await db.put('formulas', updated);
  bus.emit('formulas:changed', { id });
  return updated;
}

export async function deleteFormulaCard(id) {
  await db.softDelete('formulas', id);
  bus.emit('formulas:changed', { deletedId: id });
}

export async function seedStarterEEFormulas() {
  const starter = [
    {
      topic: 'Network Theory',
      title: 'Series RLC Resonant Frequency',
      expression: '$\\omega_0 = \\frac{1}{\\sqrt{LC}}$',
      hint: 'Rad/s in terms of L and C',
      notes: 'At resonance, $X_L = X_C$ and impedance is purely resistive ($Z = R$).'
    },
    {
      topic: 'Power Systems',
      title: 'Lossless Line Surge Impedance',
      expression: '$Z_c = \\sqrt{\\frac{L}{C}}$',
      hint: 'Ratio of per-unit-length L and C',
      notes: 'Surge Impedance Loading: $\\text{SIL} = V_{LL}^2 / Z_c$.'
    },
    {
      topic: 'Electrical Machines',
      title: 'Induction Motor Synchronous Speed',
      expression: '$N_s = \\frac{120 f}{P}$',
      hint: 'In rpm using frequency f and poles P',
      notes: 'Slip $s = (N_s - N_r)/N_s$, rotor frequency $f_r = s f$.'
    },
    {
      topic: 'Control Systems',
      title: 'Root Locus Centroid of Asymptotes',
      expression: '$\\sigma_a = \\frac{\\sum P_i - \\sum Z_i}{n - m}$',
      hint: 'Sum of poles minus sum of zeros divided by excess poles',
      notes: 'Asymptote angles: $\\theta_k = \\frac{(2k+1)180^\\circ}{n - m}$.'
    },
    {
      topic: 'Power Electronics',
      title: 'Buck Converter CCM Output Voltage',
      expression: '$V_o = D V_s$',
      hint: 'Duty ratio D times input voltage',
      notes: 'Valid in continuous conduction mode for ideal switches.'
    }
  ];

  for (const item of starter) await saveFormulaCard(item);
  return starter.length;
}

export function openFormulaDrillModal(cards = []) {
  if (!cards.length) return toast('Add at least one formula card to start a flashcard drill.', 'info');
  const deck = [...cards].sort(() => Math.random() - 0.5);
  let idx = 0;
  let revealed = false;

  const { card } = openModal({
    title: 'Formula Flashcard Drill',
    bodyHTML: '<div id="fc-stage"></div>',
    onMount: (modalCard, close) => {
      modalCard.style.width = 'min(580px, 100%)';

      async function renderCard() {
        const current = deck[idx];
        const stage = modalCard.querySelector('#fc-stage');
        stage.innerHTML = `
          <div class="fc-meta">
            <span class="badge badge-blue">${escapeHTML(current.topic)}</span>
            <span class="muted-small">Card ${idx + 1} / ${deck.length}</span>
          </div>
          <div class="fc-card">
            <div class="fc-front">
              <div class="eyebrow">RECALL FORMULA</div>
              <h3 class="fc-title">${escapeHTML(current.title)}</h3>
              ${current.hint ? `<p class="muted-small" style="margin-top:6px">Hint: ${escapeHTML(current.hint)}</p>` : ''}
            </div>
            ${
              revealed
                ? `<div class="fc-back">
                    <div class="fc-expr">${renderRichHTML(current.expression)}</div>
                    ${current.notes ? `<div class="muted-note">${renderRichHTML(current.notes)}</div>` : ''}
                  </div>`
                : `<div class="fc-hidden-box"><button type="button" class="btn btn-primary" id="fc-reveal-btn">Reveal Formula</button></div>`
            }
          </div>
          <div class="action-row" style="justify-content:space-between; margin-top:14px">
            <button type="button" class="btn btn-ghost btn-sm" id="fc-prev" ${idx === 0 ? 'disabled' : ''}>← Prev</button>
            <div style="display:flex; gap:8px">
              <button type="button" class="btn btn-secondary btn-sm" id="fc-toggle-master">
                ${current.mastered ? '★ Mastered' : '☆ Mark Mastered'}
              </button>
              <button type="button" class="btn btn-primary btn-sm" id="fc-next">
                ${idx === deck.length - 1 ? 'Finish Drill' : 'Next →'}
              </button>
            </div>
          </div>
        `;

        stage.querySelector('#fc-reveal-btn')?.addEventListener('click', () => { revealed = true; renderCard(); });
        stage.querySelector('#fc-prev')?.addEventListener('click', () => { if (idx > 0) { idx--; revealed = false; renderCard(); } });
        stage.querySelector('#fc-toggle-master')?.addEventListener('click', async () => {
          const updated = await toggleFormulaMastered(current.id);
          if (updated) current.mastered = updated.mastered;
          renderCard();
        });
        stage.querySelector('#fc-next')?.addEventListener('click', () => {
          if (idx < deck.length - 1) { idx++; revealed = false; renderCard(); }
          else { toast('Formula drill complete!', 'success'); close(); }
        });

        await hydrateRichContent(stage, null);
      }

      renderCard();
    },
    actions: [{ label: 'Close', className: 'btn-ghost', onClick: (close) => close() }]
  });

  return card;
}
