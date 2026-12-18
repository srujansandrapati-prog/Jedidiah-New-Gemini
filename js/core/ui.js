import { escapeHTML } from './util.js';

export function toast(message, type = 'info', duration = 3000) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${type !== 'info' ? `toast-${type}` : ''}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => el.remove(), duration);
}

export function openModal({ title = '', bodyHTML = '', actions = [], onMount = null }) {
  const root = document.getElementById('modal-root');
  root.innerHTML = '';
  root.hidden = false;

  const card = document.createElement('div');
  card.className = 'modal-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.innerHTML = `
    <div class="card-header">
      <h2 class="card-title">${escapeHTML(title)}</h2>
      <button type="button" class="icon-btn" data-close-modal aria-label="Close">✕</button>
    </div>
    <div class="modal-body">${bodyHTML}</div>
    <div class="modal-actions"></div>
  `;

  const close = () => {
    root.hidden = true;
    root.innerHTML = '';
  };

  card.querySelector('[data-close-modal]').addEventListener('click', close);
  root.onclick = (e) => { if (e.target === root) close(); };

  const actionsEl = card.querySelector('.modal-actions');
  for (const act of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ${act.className || 'btn-ghost'}`;
    btn.textContent = act.label;
    btn.addEventListener('click', () => act.onClick?.(close, card));
    actionsEl.appendChild(btn);
  }

  root.appendChild(card);
  if (onMount) onMount(card, close);
  return { close, card };
}

export function confirmDialog(title, message) {
  return new Promise((resolve) => {
    openModal({
      title,
      bodyHTML: `<p>${escapeHTML(message)}</p>`,
      actions: [
        { label: 'Cancel', className: 'btn-ghost', onClick: (close) => { close(); resolve(false); } },
        { label: 'Confirm', className: 'btn-primary', onClick: (close) => { close(); resolve(true); } }
      ]
    });
  });
}

export function emptyStateHTML(title, subtitle, actionBtnHTML = '') {
  return `
    <div class="card empty-state">
      <h3>${escapeHTML(title)}</h3>
      <p>${escapeHTML(subtitle)}</p>
      ${actionBtnHTML ? `<div style="margin-top:14px">${actionBtnHTML}</div>` : ''}
    </div>
  `;
}

export function captureInputFocus(container) {
  const active = document.activeElement;
  if (!active || !container.contains(active) || !active.id) return () => {};
  const id = active.id;
  const start = active.selectionStart;
  const end = active.selectionEnd;
  return () => {
    const next = container.querySelector(`#${CSS.escape(id)}`);
    if (next) {
      next.focus();
      if (typeof start === 'number' && typeof next.setSelectionRange === 'function') {
        next.setSelectionRange(start, end ?? start);
      }
    }
  };
}
