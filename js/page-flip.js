let sharedAudioCtx = null;

export function playPageFlipSound(muted = false) {
  if (muted) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx) sharedAudioCtx = new AudioCtx();
    if (sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume();

    const ctx = sharedAudioCtx;
    const duration = 0.16;
    const sampleCount = Math.floor(ctx.sampleRate * duration);
    const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
    const data = buffer.getChannelData(0);

    for (let i = 0; i < sampleCount; i++) {
      const env = Math.sin((i / sampleCount) * Math.PI);
      data[i] = (Math.random() * 2 - 1) * env * 0.25;
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1400, ctx.currentTime);
    filter.frequency.exponentialRampToValueAtTime(2800, ctx.currentTime + duration);
    filter.Q.value = 1.2;

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.001, ctx.currentTime);
    gain.gain.linearRampToValueAtTime(0.18, ctx.currentTime + 0.04);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    noise.start();
  } catch {}
}

export function attachPageFlip(bookEl, { onNext, onPrev, soundEnabled = () => true } = {}) {
  if (!bookEl) return () => {};

  let dragging = false;
  let startX = 0;
  let startY = 0;
  let deltaX = 0;
  let lockedHorizontal = false;
  const THRESHOLD_PX = 64;

  const resetVisual = () => {
    bookEl.style.setProperty('--flip-shift', '0px');
    bookEl.style.setProperty('--flip-tilt', '0deg');
    bookEl.classList.remove('is-dragging');
  };

  const animateTurn = (direction, callback) => {
    const cls = direction === 'next' ? 'flip-anim-next' : 'flip-anim-prev';
    playPageFlipSound(!soundEnabled());
    bookEl.classList.add(cls);
    setTimeout(() => {
      bookEl.classList.remove(cls);
      callback?.();
    }, 210);
  };

  const onPointerDown = (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (e.target.closest('button, a, input, textarea, select, audio, video')) return;
    dragging = true;
    lockedHorizontal = false;
    startX = e.clientX;
    startY = e.clientY;
    deltaX = 0;
    bookEl.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;

    if (!lockedHorizontal) {
      if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 10) {
        dragging = false;
        resetVisual();
        return;
      }
      if (Math.abs(dx) > 10) {
        lockedHorizontal = true;
        bookEl.classList.add('is-dragging');
      }
    }

    if (lockedHorizontal) {
      deltaX = dx;
      const clampedShift = Math.max(-110, Math.min(110, dx * 0.45));
      const tilt = Math.max(-9, Math.min(9, dx * -0.05));
      bookEl.style.setProperty('--flip-shift', `${clampedShift}px`);
      bookEl.style.setProperty('--flip-tilt', `${tilt}deg`);
    }
  };

  const finishDrag = () => {
    if (!dragging) return;
    dragging = false;
    resetVisual();

    if (!lockedHorizontal) return;
    if (deltaX <= -THRESHOLD_PX) animateTurn('next', onNext);
    else if (deltaX >= THRESHOLD_PX) animateTurn('prev', onPrev);
  };

  const onKeyDown = (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === 'ArrowRight') animateTurn('next', onNext);
    else if (e.key === 'ArrowLeft') animateTurn('prev', onPrev);
  };

  bookEl.addEventListener('pointerdown', onPointerDown);
  bookEl.addEventListener('pointermove', onPointerMove);
  bookEl.addEventListener('pointerup', finishDrag);
  bookEl.addEventListener('pointercancel', finishDrag);
  window.addEventListener('keydown', onKeyDown);

  return () => {
    bookEl.removeEventListener('pointerdown', onPointerDown);
    bookEl.removeEventListener('pointermove', onPointerMove);
    bookEl.removeEventListener('pointerup', finishDrag);
    bookEl.removeEventListener('pointercancel', finishDrag);
    window.removeEventListener('keydown', onKeyDown);
  };
}
