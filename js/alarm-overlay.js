import { escapeHTML } from './core/util.js';
import { platform } from './platform.js';
import { verifyChallengeAnswer } from './challenges.js';

let activeAlarm = null;
let challengeIndex = 0;
let webAudioTimer = null;
let webAudioCtx = null;
let backListener = null;
let motionHandler = null;
let onResolvedCallback = null;
let onSnoozeCallback = null;

function startWebAlarmSound() {
  if (platform.isNative) return;
  stopWebAlarmSound();

  const pulse = () => {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!webAudioCtx) webAudioCtx = new AudioCtx();
      if (webAudioCtx.state === 'suspended') webAudioCtx.resume();

      const now = webAudioCtx.currentTime;
      [880, 1108.73, 880].forEach((freq, i) => {
        const osc = webAudioCtx.createOscillator();
        const gain = webAudioCtx.createGain();
        osc.type = 'sawtooth';
        osc.frequency.value = freq;
        const t0 = now + i * 0.22;
        gain.gain.setValueAtTime(0.001, t0);
        gain.gain.linearRampToValueAtTime(0.22, t0 + 0.04);
        gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.2);
        osc.connect(gain);
        gain.connect(webAudioCtx.destination);
        osc.start(t0);
        osc.stop(t0 + 0.21);
      });
    } catch {}
  };

  pulse();
  webAudioTimer = setInterval(pulse, 1400);
}

function stopWebAlarmSound() {
  if (webAudioTimer) { clearInterval(webAudioTimer); webAudioTimer = null; }
  if (webAudioCtx) { webAudioCtx.close().catch(() => {}); webAudioCtx = null; }
}

function detachMotion() {
  if (motionHandler) { window.removeEventListener('devicemotion', motionHandler); motionHandler = null; }
}

export function isAlarmOverlayOpen() {
  return Boolean(activeAlarm);
}

export function showAlarmOverlay(alarm, { onResolved, onSnooze } = {}) {
  activeAlarm = alarm;
  challengeIndex = 0;
  onResolvedCallback = onResolved || null;
  onSnoozeCallback = onSnooze || null;

  platform.wakeLock.acquire();
  startWebAlarmSound();

  if (!backListener) {
    backListener = platform.app.onBack(() => {
      const feedback = document.getElementById('alarm-feedback');
      if (feedback) feedback.textContent = 'Back button locked — solve the challenge to stop the alarm.';
    });
  }

  renderOverlay();
}

async function finishAlarm() {
  const finished = activeAlarm;
  detachMotion();
  stopWebAlarmSound();
  platform.wakeLock.release();

  if (backListener?.remove) { backListener.remove(); backListener = null; }
  await platform.alarms.stopRinging();

  const root = document.getElementById('alarm-overlay-root');
  if (root) { root.hidden = true; root.innerHTML = ''; }

  activeAlarm = null;
  if (onResolvedCallback) onResolvedCallback(finished);
}

function renderOverlay() {
  const root = document.getElementById('alarm-overlay-root');
  if (!root || !activeAlarm) return;
  detachMotion();

  const pack = Array.isArray(activeAlarm.pack) && activeAlarm.pack.length
    ? activeAlarm.pack
    : [{ type: 'math', prompt: '15 + 27 = ?', answer: '42', hint: 'Enter exact integer.' }];

  const current = pack[challengeIndex] || pack[0];
  const isStrict = Boolean(activeAlarm.strict);
  const canSnooze = !isStrict && Boolean(activeAlarm.snoozeAllowed);

  root.hidden = false;
  root.innerHTML = `
    <div class="alarm-screen">
      <div class="alarm-card">
        <div class="alarm-top-row">
          <span class="badge ${isStrict ? 'badge-red' : 'badge-warn'}">
            ${isStrict ? 'STRICT ALARM · NO SNOOZE' : 'SCHEDULE ALARM'}
          </span>
          <span class="alarm-step-pill">Challenge ${challengeIndex + 1} / ${pack.length}</span>
        </div>

        <h1 class="alarm-title">${escapeHTML(activeAlarm.title || 'Time to Focus')}</h1>
        <div class="alarm-time-sub">${escapeHTML(activeAlarm.timeLabel || '')}</div>

        <div class="alarm-challenge-box" id="alarm-challenge-box">
          ${renderChallengeBody(current)}
        </div>

        <div id="alarm-feedback" class="alarm-feedback"></div>

        <div class="alarm-footer-actions">
          ${canSnooze ? `<button type="button" class="btn btn-ghost" id="alarm-snooze-btn">Snooze 5 min</button>` : ''}
          ${!isStrict ? `<button type="button" class="btn btn-secondary" id="alarm-dismiss-soft">Dismiss</button>` : ''}
        </div>
      </div>
    </div>
  `;

  bindChallengeControls(root, current, pack);

  root.querySelector('#alarm-snooze-btn')?.addEventListener('click', async () => {
    const snoozed = activeAlarm;
    await finishAlarm();
    if (onSnoozeCallback) onSnoozeCallback(snoozed, 5);
  });

  root.querySelector('#alarm-dismiss-soft')?.addEventListener('click', () => {
    if (!activeAlarm.strict) finishAlarm();
  });
}

function renderChallengeBody(ch) {
  if (ch.type === 'shake') {
    return `
      <div class="alarm-ch-tag">SHAKE CHALLENGE</div>
      <p class="alarm-prompt">${escapeHTML(ch.prompt)}</p>
      <div class="shake-meter-wrap"><div class="shake-meter-fill" id="shake-meter-fill" style="width:0%"></div></div>
      <div class="shake-count-lbl" id="shake-count-lbl">0 / ${ch.targetShakes} shakes</div>
      <button type="button" class="btn btn-secondary btn-sm" id="shake-tap-fallback" style="margin-top:12px">No motion sensor? Rapid Tap Fallback</button>
    `;
  }

  if (ch.mode === 'mcq' && Array.isArray(ch.options)) {
    return `
      <div class="alarm-ch-tag">${escapeHTML((ch.topic || ch.type).toUpperCase())}</div>
      <p class="alarm-prompt">${escapeHTML(ch.prompt)}</p>
      <div class="alarm-mcq-list">
        ${ch.options.map((opt) => `
          <button type="button" class="alarm-mcq-btn" data-mcq-key="${escapeHTML(opt.key)}">
            <strong>${escapeHTML(opt.key)}.</strong> ${escapeHTML(opt.text)}
          </button>
        `).join('')}
      </div>
    `;
  }

  if (ch.type === 'verse') {
    return `
      <div class="alarm-ch-tag">TYPE VERSE · ${escapeHTML(ch.ref || '')}</div>
      <blockquote class="alarm-verse-quote">${escapeHTML(ch.prompt)}</blockquote>
      <textarea id="alarm-answer-input" class="textarea alarm-input" rows="3" placeholder="Type the verse above exactly..." autocomplete="off" spellcheck="false"></textarea>
      <button type="button" class="btn btn-primary alarm-submit-btn" id="alarm-submit-btn">Verify Verse</button>
    `;
  }

  return `
    <div class="alarm-ch-tag">${escapeHTML((ch.topic || ch.type).toUpperCase())}</div>
    <p class="alarm-prompt">${escapeHTML(ch.prompt)}</p>
    ${ch.hint ? `<p class="alarm-hint">${escapeHTML(ch.hint)}</p>` : ''}
    <input id="alarm-answer-input" class="input alarm-input" type="${ch.type === 'math' ? 'tel' : 'text'}" inputmode="${ch.type === 'math' ? 'numeric' : 'text'}" placeholder="Type your answer..." autocomplete="off" />
    <button type="button" class="btn btn-primary alarm-submit-btn" id="alarm-submit-btn">Submit Answer</button>
  `;
}

function bindChallengeControls(root, ch, pack) {
  const feedback = root.querySelector('#alarm-feedback');

  const advance = async () => {
    challengeIndex++;
    if (challengeIndex >= pack.length) await finishAlarm();
    else renderOverlay();
  };

  if (ch.type === 'shake') {
    let shakes = 0;
    const target = Number(ch.targetShakes || 20);
    let lastPeak = 0;

    const bump = () => {
      shakes++;
      const pct = Math.min(100, Math.round((shakes / target) * 100));
      const fill = root.querySelector('#shake-meter-fill');
      const lbl = root.querySelector('#shake-count-lbl');
      if (fill) fill.style.width = `${pct}%`;
      if (lbl) lbl.textContent = `${shakes} / ${target} shakes`;
      if (shakes >= target) advance();
    };

    motionHandler = (e) => {
      const acc = e.accelerationIncludingGravity || e.acceleration;
      if (!acc) return;
      const mag = Math.sqrt((acc.x || 0) ** 2 + (acc.y || 0) ** 2 + (acc.z || 0) ** 2);
      const now = Date.now();
      if (mag > 19 && now - lastPeak > 180) { lastPeak = now; bump(); }
    };
    window.addEventListener('devicemotion', motionHandler);
    root.querySelector('#shake-tap-fallback')?.addEventListener('click', bump);
    return;
  }

  if (ch.mode === 'mcq') {
    root.querySelectorAll('[data-mcq-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (verifyChallengeAnswer(ch, btn.dataset.mcqKey)) {
          feedback.textContent = '';
          advance();
        } else {
          btn.classList.add('wrong');
          feedback.textContent = 'Incorrect option — try again.';
        }
      });
    });
    return;
  }

  const input = root.querySelector('#alarm-answer-input');
  const submitBtn = root.querySelector('#alarm-submit-btn');

  if (ch.type === 'verse' && input) {
    input.addEventListener('paste', (e) => {
      e.preventDefault();
      feedback.textContent = 'Pasting is disabled — type the verse to wake up.';
    });
  }

  const check = () => {
    if (verifyChallengeAnswer(ch, input?.value || '')) {
      feedback.textContent = '';
      advance();
    } else {
      feedback.textContent = 'Not quite right — check carefully and try again.';
      input?.focus();
    }
  };

  submitBtn?.addEventListener('click', check);
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && ch.type !== 'verse') { e.preventDefault(); check(); }
  });
  setTimeout(() => input?.focus(), 60);
}
